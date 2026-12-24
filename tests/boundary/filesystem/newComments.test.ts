import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowGit,
} from "../../support/workflowGit.js";

const lint = (cwd: string, ...args: string[]) =>
  executeWorkflowFixture(
    process.execPath,
    [resolve("scripts/lint/new-comments.mjs"), ...args],
    { cwd },
  );

async function fixture() {
  const root = await createTestTempDirectory("rea-comment-policy-");
  await workflowGit(root, ["init", "-q", "--template="]);
  await writeFile(
    join(root, "old file.ts"),
    "// legacy\nexport const a = 1;\n",
  );
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "fixture"]);
  return root;
}

it("reads the old and staged sources in one Git batch", async () => {
  const root = await fixture();
  const path = join(root, "old file.ts");
  await writeFile(path, "// legacy\nexport const a = 2;\n");
  await workflowGit(root, ["add", "."]);
  await writeFile(path, "// unstaged\n");
  const trace = join(root, "trace.log");
  await executeWorkflowFixture(
    process.execPath,
    [resolve("scripts/lint/new-comments.mjs"), "--staged"],
    { cwd: root, env: { ...process.env, GIT_TRACE: trace } },
  );
  const calls = await readFile(trace, "utf8");
  expect(calls.match(/git cat-file --batch/gu)).toHaveLength(1);
  expect(calls).not.toContain("git ls-tree");
});

it("locates real JS and TS comments including inline blocks without interpreting sample text", async () => {
  const root = await fixture();
  const path = join(root, "new.mts");
  await writeFile(
    path,
    [
      'const url = "https://example.test/";',
      "const sample = `// text /* text */`;",
      "const pattern = /[/*]/;",
      "/** prose */",
      "const value = /* label */ 1; // trailing",
      "/* first",
      "   second */",
    ].join("\r\n"),
  );
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /new\.mts:4:1: new standalone.*:5:15: new inline.*:5:30: new inline.*:6:1: new standalone/su,
    ),
  });
  await workflowGit(root, ["add", "."]);
  await writeFile(path, "export const value = 1;");
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new.mts:5:30: new inline"),
  });
});

it("checks HTML and template comments without treating examples or data as code", async () => {
  const root = await fixture();
  const page = join(root, "page.html");
  const template = join(root, "header.html.tmpl");
  const clean = [
    "<!-- website:theme:start -->",
    "<!-- prettier-ignore -->",
    "<!-- SPDX-License-Identifier: MIT -->",
    "<pre><code>// example</code></pre>",
    '<div title="<!-- value -->">/* literal */</div>',
    '<script type="application/json">{"example":"// text"}</script>',
    '<script src="app.js">// fallback data</script>',
    "<script>/** @type {number} */ const count = 1;</script>",
    '<script>const url = "https://example.test/";</script>',
    '<style>p::before { content: "/* text */"; }</style>',
    "<style>/* stylelint-disable color-no-hex */</style>",
    "<!-- website:theme:end -->",
  ].join("\n");
  await writeFile(page, clean);
  await writeFile(template, "<script>start()</script>");
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(template, "<script>start(); // note\n</script>");
  await writeFile(
    page,
    [
      "<!-- history -->",
      '<template><script type="module">',
      "  // context",
      "</script></template>",
      "<noscript>",
      "<!-- fallback -->",
      "<style>p { /* color */ color: red }</style>",
      "</noscript>",
    ].join("\r\n"),
  );
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /header\.html\.tmpl:1:18: new inline.*page\.html:1:1: new standalone.*page\.html:3:3: new standalone.*page\.html:6:1: new standalone.*page\.html:7:12: new inline/su,
    ),
  });
});

it("loads only the comment parsers needed by each invocation", async () => {
  const root = await fixture();
  await writeFile(join(root, "workflow.yml"), "name: test # note\n");
  await workflowGit(root, ["add", "workflow.yml"]);
  await workflowGit(root, ["commit", "-qm", "workflow"]);

  const trace = join(root, "parser-loads.mjs");
  await writeFile(
    trace,
    `import { registerHooks } from "node:module";
     const requested = new Set();
     registerHooks({
       resolve(id, context, next) {
         if (id === "@babel/parser" || id === "yaml") requested.add(id);
         return next(id, context);
       }
     });
     process.on("exit", () => process.stderr.write([...requested].sort().join(",")));`,
  );
  const check = (...args: string[]) =>
    executeWorkflowFixture(
      process.execPath,
      [
        "--import",
        pathToFileURL(trace).href,
        resolve("scripts/lint/new-comments.mjs"),
        ...args,
      ],
      { cwd: root },
    );
  expect((await check("--staged")).stderr).toBe("");
  expect((await check("--audit", "old file.ts")).stderr).toBe("@babel/parser");
  expect((await check("--audit", "workflow.yml")).stderr).toBe("yaml");
  await expect(check("--audit")).resolves.toMatchObject({
    stdout: "old file.ts:1:1: standalone\nworkflow.yml:1:12: inline\n",
    stderr: "@babel/parser,yaml",
  });
});

it("checks YAML comments without reading action pins, quoted values or script bodies as prose", async () => {
  const root = await fixture();
  const path = join(root, "workflow.yml");
  const clean = [
    "steps:",
    `  - uses: actions/checkout@${"a".repeat(40)} # v7.0.1`,
    "  - name: '# text'",
    "    run: |",
    "      # shell data",
    "      echo https://example.test/#part",
  ].join("\r\n");
  await writeFile(path, clean);
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(path, "# note\r\n" + clean.replace("run: |", "run: | # why"));
  await workflowGit(root, ["add", "."]);
  await writeFile(path, clean);
  await expect(lint(root, "--staged", "HEAD")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /workflow\.yml:1:1: new standalone.*workflow\.yml:5:12: new inline/su,
    ),
  });
});

it("distinguishes Python and native comments from directives and literal data", async () => {
  const root = await fixture();
  const samples = {
    "tool.py":
      '#!/usr/bin/env python3\n# coding: utf-8\ns = """\n# value\n"""  # noqa: E123',
    "script.py": "script = r'''\n# embedded data\n'''",
    "main.c": '#include <stdio.h>\nconst char *s = "// data";',
    "test.hpp": 'auto s = R"tag(/* data */)tag";',
    "main.m": 'id s = @"// data";',
    "Test.java": 'class Test { String s = "/* data */"; }',
    "App.cs": 'string s = @"// data";',
    "test.swift": 'let s = """\n// data\n"""',
  };
  for (const [name, source] of Object.entries(samples))
    await writeFile(join(root, name), source + "\n");
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  for (const [name, source] of Object.entries(samples)) {
    const note = name.endsWith(".py") ? "# why" : "// why";
    await writeFile(join(root, name), source + "\n" + note + "\n");
  }
  await writeFile(join(root, "input.py"), "x = 1  # why\n");
  await writeFile(
    join(root, "input.cpp"),
    "int n = /* unit\n label */ 1;\n  /** doc */\n",
  );
  await writeFile(join(root, "nested.swift"), "/* outer /* inner */ tail */\n");
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "record source comments"]);
  const { stdout } = await lint(
    root,
    "--audit",
    ...Object.keys(samples),
    "input.py",
    "input.cpp",
    "nested.swift",
  );
  expect(stdout.trim().split("\n")).toEqual([
    "App.cs:2:1: standalone",
    "Test.java:2:1: standalone",
    "input.cpp:1:9: inline",
    "input.cpp:3:3: standalone",
    "input.py:1:8: inline",
    "main.c:3:1: standalone",
    "main.m:2:1: standalone",
    "nested.swift:1:1: standalone",
    "script.py:4:1: standalone",
    "test.hpp:2:1: standalone",
    "test.swift:4:1: standalone",
    "tool.py:6:1: standalone",
  ]);
});

it("preserves Ruby magic comments without exempting prose or inactive directives", async () => {
  const root = await fixture();
  const samples = {
    "header.rb": [
      "#!/usr/bin/env ruby",
      "# encoding: utf-8",
      "# frozen_string_literal: true",
      "puts 'ok'",
      "# warn_indent: false",
      "# shareable_constant_value: literal",
      "DATA = []",
    ],
    "modeline.rb": [
      "# -*- coding: utf-8; mode: ruby; frozen_string_literal: true -*-",
      "# shareable_constant_value: experimental_copy",
      "# shareable_constant_value: experimental_everything",
      "# shareable_constant_value: none",
    ],
    "simple.rb": [
      "# -*- frozen_string_literal: true -*-",
      "# warn_indent: true",
    ],
    "quoted.rb": [
      '# frozen-string-literal: "true"',
      "puts 'ok' # warn_indent: true",
    ],
  };
  for (const [name, lines] of Object.entries(samples))
    await writeFile(join(root, name), lines.join("\n"));
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).resolves.toMatchObject({ stderr: "" });

  await writeFile(
    join(root, "notes.rb"),
    [
      "# -*- frozen_string_literal: true; note -*-",
      "# warn_indent: true for the next method",
      "# shareable_constant_value: sometimes",
      "puts 'ok' # shareable_constant_value: literal",
      "# frozen_string_literal: true",
    ].join("\n"),
  );
  await workflowGit(root, ["add", "notes.rb"]);
  await workflowGit(root, ["commit", "-qm", "record Ruby comments"]);
  const { stdout } = await lint(root, "--audit", "notes.rb");
  expect(stdout.trim().split("\n")).toEqual([
    "notes.rb:1:1: standalone",
    "notes.rb:2:1: standalone",
    "notes.rb:3:1: standalone",
    "notes.rb:4:11: inline",
    "notes.rb:5:1: standalone",
  ]);
});

it("checks build and fixture sources while preserving directives, literals and assembly operands", async () => {
  const root = await fixture();
  const samples = {
    "config.toml": ['value = """', "# data", '"""', "count = 1 # note"],
    "fixture.sol": [
      "// SPDX-License-Identifier: MIT",
      'string constant data = "// literal";',
      "/* note */",
      "contract Example {} // note",
    ],
    "layout.ld": ["SECTIONS { .text : { *(.text) } }", "/* note */"],
    "probe.S": [
      "#define VALUE 42",
      '  .asciz "/* data */"',
      "  mov r0, #VALUE // note",
      "  .word 1 /* note */",
    ],
    "route.rb": [
      "# frozen_string_literal: true",
      'puts "# data" # note',
      "=begin",
      "note",
      "=end",
    ],
    "verify.go": [
      "//go:build linux",
      "// +build linux",
      "",
      "package main",
      "var s = `// data`",
      "// note",
    ],
  };
  for (const [file, lines] of Object.entries(samples))
    await writeFile(join(root, file), lines.join("\n"));
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("probe.S:3:18: new inline"),
  });
  await workflowGit(root, ["commit", "-qm", "record fixture sources"]);
  const { stdout } = await lint(root, "--audit", ...Object.keys(samples));
  expect(stdout.trim().split("\n")).toEqual([
    "config.toml:4:11: inline",
    "fixture.sol:3:1: standalone",
    "fixture.sol:4:21: inline",
    "layout.ld:2:1: standalone",
    "probe.S:3:18: inline",
    "probe.S:4:11: inline",
    "route.rb:2:15: inline",
    "route.rb:3:1: standalone",
    "verify.go:6:1: standalone",
  ]);
});

it("checks Makefiles and fixture languages without treating literals or indices as prose", async () => {
  const root = await fixture();
  const samples = {
    "App.csproj": [
      "<Project><![CDATA[<!-- data -->]]>",
      "<!-- note -->",
      "</Project>",
    ],
    "Main.smali": [
      'const-string v0, "a\\"#data" # note',
      "const/16 v0, '#'",
      "# note",
    ],
    Makefile: [
      "VALUE := literal\\#value # note",
      "all:",
      "\t@echo '# data' # note",
    ],
    "arm.s": [
      "movz x0, #0x20 // note",
      "movk x0, #0x40, lsl #16",
      '.ascii "; # // data"',
      "/* note */",
      "svc # 0",
      "mov x0, # 4",
    ],
    "gnu.s": [
      "nop; ret",
      ".type marker, @function",
      ".byte 97 # note",
      ".byte 'a # note",
      ".byte '#",
      ".byte '\\n # note",
    ],
    "module.wat": [
      '(module (func (;0;) (export ";; data (; data ;)"))',
      "  (; outer (; inner ;) end ;)",
      "  ;; note",
      ")",
    ],
    "other.cfg": ["# unrelated syntax"],
    "probe.s": ['.setcpu "6502"', "lda #7 ; note", "; note"],
    "proguard.cfg": ["-repackageclasses 'a#b' # note", "# note"],
  };
  for (const [file, lines] of Object.entries(samples))
    await writeFile(join(root, file), lines.join("\n"));
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("module.wat:2:3: new standalone"),
  });
  await workflowGit(root, ["commit", "-qm", "record fixture comments"]);
  const { stdout } = await lint(root, "--audit", ...Object.keys(samples));
  expect(stdout.trim().split("\n")).toEqual([
    "App.csproj:2:1: standalone",
    "Main.smali:1:29: inline",
    "Main.smali:3:1: standalone",
    "Makefile:1:25: inline",
    "Makefile:3:17: inline",
    "arm.s:1:16: inline",
    "arm.s:4:1: standalone",
    "gnu.s:3:10: inline",
    "gnu.s:4:10: inline",
    "gnu.s:6:11: inline",
    "module.wat:2:3: standalone",
    "module.wat:3:3: standalone",
    "probe.s:2:8: inline",
    "probe.s:3:1: standalone",
    "proguard.cfg:1:25: inline",
    "proguard.cfg:2:1: standalone",
  ]);
});

it("checks shell, hook and CSS notes without treating script or stylesheet data as prose", async () => {
  const root = await fixture();
  await mkdir(join(root, ".husky"));
  const samples = {
    ".husky/pre-commit": ["# note", "echo ok"],
    ".husky/pre-push": ["echo ok # note"],
    "build.bash": ["echo a#b # note"],
    "build.bat": [":: note", "rem SPDX-License-Identifier: MIT"],
    "run.sh": [
      "#!/bin/sh",
      "# shellcheck disable=SC2086",
      'echo "$#" "${name#prefix}" "# data"',
      "cat <<'END'",
      "# data",
      "END",
      "# note",
      "echo ok # note",
    ],
    "run.ps1": [
      "#Requires -Version 7",
      "$s = @'",
      "# data",
      "'@",
      "<# multi",
      "line #>",
      "$s # note",
    ],
    "run.cmd": [
      "@echo off",
      "echo rem data",
      "echo ok ^& rem data",
      "@REM note",
      "echo ok & rem note",
    ],
    "site.css": [
      'a { content: "/* data */"; color: #fff; }',
      "/* note",
      " */",
      "a { /* note */ color: red; }",
      "/* stylelint-disable-next-line color-no-hex */",
      "/*# sourceMappingURL=site.css.map */",
    ],
  };
  for (const [file, lines] of Object.entries(samples))
    await writeFile(join(root, file), lines.join("\r\n"));
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /pre-commit:1:1: new standalone.*run\.sh:8:9: new inline.*site\.css:4:5: new inline/su,
    ),
  });
  await workflowGit(root, ["commit", "-qm", "record scripts and styles"]);
  const { stdout } = await lint(root, "--audit", ...Object.keys(samples));
  expect(stdout.trim().split("\n")).toEqual([
    ".husky/pre-commit:1:1: standalone",
    ".husky/pre-push:1:9: inline",
    "build.bash:1:10: inline",
    "build.bat:1:1: standalone",
    "run.cmd:4:1: standalone",
    "run.cmd:5:11: inline",
    "run.ps1:5:1: standalone",
    "run.ps1:7:4: inline",
    "run.sh:7:1: standalone",
    "run.sh:8:9: inline",
    "site.css:2:1: standalone",
    "site.css:4:5: inline",
  ]);
});

it("recognizes Ghidra category headers only on REA scripts", async () => {
  const root = await fixture();
  const bridge = "bridge/ghidra/ReaGhidraBridge.java";
  const probe = "tests/conformance/ghidra/ReaDecodeProbe.java";
  await mkdir(join(root, "bridge/ghidra"), { recursive: true });
  await mkdir(join(root, "tests/conformance/ghidra"), { recursive: true });
  await writeFile(join(root, bridge), "// @category REA\n// note\n");
  await writeFile(join(root, probe), "//@category REA Verification\n");
  await writeFile(join(root, "Other.java"), "// @category REA\n");
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "record script categories"]);
  const { stdout } = await lint(root, "--audit", bridge, probe, "Other.java");
  expect(stdout.trim().split("\n")).toEqual([
    "Other.java:1:1: standalone",
    `${bridge}:2:1: standalone`,
  ]);
});

it("allows deletion and renaming but catches replacements and extra copies against a PR base", async () => {
  const root = await fixture();
  const base = await workflowGit(root, ["rev-parse", "HEAD"]);
  await workflowGit(root, ["mv", "old file.ts", "new file.ts"]);
  await expect(lint(root, "--staged")).resolves.toMatchObject({ stderr: "" });
  const file = join(root, "new file.ts");
  await writeFile(file, "export const a = 1;\n");
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(file, "export const a = 1; // legacy\n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new file.ts:1:21: new inline"),
  });
  await writeFile(file, "// legacy\n// legacy\nexport const a = 1;\n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new file.ts:2:1: new standalone"),
  });
  await writeFile(file, "// replacement\nexport const a = 1;\n");
  await workflowGit(root, ["commit", "-am", "replace"]);
  await expect(lint(root, "--staged", base)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new file.ts:1:1: new standalone"),
  });
  await expect(lint(root, "--audit", "new file.ts")).resolves.toMatchObject({
    stdout: "new file.ts:1:1: standalone\n",
  });
});

it("detects edits inside multiline comments and fails when the base is unavailable", async () => {
  const root = await fixture();
  const file = join(root, "old file.ts");
  await writeFile(file, "/*\n title\n body\n*/\n");
  await workflowGit(root, ["commit", "-am", "block"]);
  await writeFile(file, "/*\n title\n new body\n*/\n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("old file.ts:1:1: new standalone"),
  });
  await expect(lint(root, "--staged", "absent-revision")).rejects.toMatchObject(
    {
      code: 1,
      stderr: expect.stringContaining("absent-revision"),
    },
  );
});

it("keeps typed JS, notices, compiler directives and reasoned architecture markers", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "typed.mjs"),
    [
      "#!/usr/bin/env node",
      "/* SPDX-License-Identifier: MIT */",
      "/** @param {number} n */",
      "export const identity = (n) => /** @type {number} */ (n);",
    ].join("\n"),
  );
  await writeFile(
    join(root, "valid.ts"),
    [
      "/** @alias */",
      "export const interval = poll;",
      "// @ts-expect-error invalid input under test",
      "const value: number = false;",
      "// oxlint-disable-next-line no-empty-pattern -- test runner contract",
      "const {} = {};",
      "const result = value ?? 0; // optional-fact-default: display only",
      "// distinct-adapter: checks the CLI exit code",
    ].join("\n"),
  );
  await writeFile(
    join(root, "deadline.test.ts"),
    "// @module-tag long-running\n",
  );
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(join(root, "empty.ts"), "// generation-cap:  \n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("empty.ts:1:1: new standalone"),
  });
});

it("keeps typed JSDoc without exempting descriptions beside required tags", async () => {
  const root = await fixture();
  const file = join(root, "annotations.mjs");
  await writeFile(
    file,
    [
      "/**",
      " * @template T",
      " * @typedef {{",
      " *   item: T",
      " * }} Box",
      " */",
      "/** @callback Predicate",
      " * @param {string} value",
      " * @returns {boolean} */",
      "/** @overload",
      " * @param {string} value",
      " * @return {string} */",
      "/** @param {number} value",
      " * @returns {number} */",
      "export const identity = (value) => value;",
      "/** @internal */",
      "const sample = /** @type {Box<number>} */ ({ item: 1 });",
    ].join("\n"),
  );
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(
    file,
    [
      "/** Explanation.",
      " * @param {number} n",
      " */",
      "/** @param {number} n trailing explanation */",
      "/** @typedef {object} Options",
      " * @property {string} label details */",
      "/** @type {number} @description prose */",
      "/** @public details */",
      "/** @callback Callback",
      " * @param {number} n hidden note */",
      "export const value = 1;",
    ].join("\n"),
  );
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /annotations\.mjs:1:1: new standalone.*:4:1: new standalone.*:5:1: new standalone.*:7:1: new standalone.*:8:1: new standalone.*:9:1: new standalone/su,
    ),
  });
});

it("ignores upstream comments added between the PR event and its tested merge", async () => {
  const root = await fixture();
  const eventBase = await workflowGit(root, ["rev-parse", "HEAD"]);
  await workflowGit(root, ["checkout", "-qb", "candidate"]);
  const path = join(root, "candidate.ts");
  await writeFile(path, "export const candidate = 1;\n");
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "candidate"]);
  await workflowGit(root, ["checkout", "-qb", "upstream", eventBase]);
  await writeFile(join(root, "upstream.ts"), "// upstream only\nexport {};\n");
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "advance base"]);
  await workflowGit(root, [
    "merge",
    "--no-ff",
    "-qm",
    "test merge",
    "candidate",
  ]);
  await expect(lint(root, "--staged", eventBase)).rejects.toMatchObject({
    stderr: expect.stringContaining("upstream.ts:1:1: new standalone"),
  });
  await expect(lint(root, "--staged", "HEAD^1")).resolves.toMatchObject({
    stderr: "",
  });
  await writeFile(path, "// candidate only\nexport const candidate = 1;\n");
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged", "HEAD^1")).rejects.toMatchObject({
    stderr: expect.stringContaining("candidate.ts:1:1: new standalone"),
  });
});

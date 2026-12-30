import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const guide = readFileSync(
  new URL("./public/guides/javascript/index.html", import.meta.url),
  "utf8",
);
function sample(id, page = guide) {
  assert.ok(page.includes('data-copy="' + id + '"'));
  const start = '<code id="' + id + '">';
  assert.ok(page.includes(start));
  return page.split(start)[1].split("</code>")[0].replaceAll("&gt;", ">");
}

await test("the FAQ analysis command accepts paths with spaces in one paste", () => {
  const faq = readFileSync(
    new URL("./public/faq/index.html", import.meta.url),
    "utf8",
  );
  const command = sample("faq-cli-analysis", faq);
  assert.doesNotMatch(command, /[\r\n]/);
  assert.match(command, /analyze-javascript-application "[^"]+" --json$/);
});

await test("Notes analysis is one command in PowerShell 7 and POSIX shells", () => {
  const command = sample("javascript-command");
  assert.doesNotMatch(command, /[\r\n]/);
  assert.match(command, /--detail complete --json > notes-evidence\.json$/);
});

await test("the Notes PowerShell 5.1 examples keep redirection inside cmd", () => {
  for (const id of ["javascript-analysis-win", "javascript-trace-win"]) {
    assert.match(
      sample(id),
      /^cmd\.exe \/d \/c --% ".+ > notes-(evidence|trace)\.json"$/,
    );
  }
});

await test(
  "Windows PowerShell passes the complete UTF-8 Notes evidence to the trace",
  {
    skip: process.platform !== "win32",
  },
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "Notes example "));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const evidence = { evidence_id: "example", label: "café 東京" };
    writeFileSync(join(cwd, "fixture.json"), JSON.stringify(evidence));
    writeFileSync(
      join(cwd, "npx.cmd"),
      [
        "@echo off",
        'if "%3"=="analyze-javascript-application" if "%~4"==".\\Notes folder" type fixture.json',
        'if "%3"=="trace-application-feature" node -e "process.stdin.pipe(process.stdout)"',
      ].join("\r\n"),
    );
    for (const id of ["javascript-analysis-win", "javascript-trace-win"]) {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          sample(id).replace(".\\notes-example", ".\\Notes folder"),
        ],
        {
          cwd,
          timeout: 15000,
          windowsHide: true,
        },
      );
    }
    assert.deepEqual(
      JSON.parse(readFileSync(join(cwd, "notes-trace.json"), "utf8")),
      {
        application: evidence,
        seed: { kind: "channel", value: "notes:export" },
        direction: "both",
      },
    );
  },
);

await test("the native and Ghidra one-function commands paste as one line", () => {
  const pages = [
    ["native-command", "guides/native/index.html"],
    ["ghidra-function", "guides/ghidra-ida-ai-agent/index.html"],
  ];
  for (const [id, path] of pages) {
    const page = readFileSync(
      new URL("./public/" + path, import.meta.url),
      "utf8",
    );
    const command = sample(id, page);
    assert.doesNotMatch(command, /[\r\n]/, id);
    assert.match(
      command,
      /^npx -y rea-agents@latest function \/absolute\/path\/to\/program main --provider ghidra --json$/,
      id,
    );
  }
});

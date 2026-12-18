import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { executePortableCommand as execute } from "../lib/portable-command.mjs";
import { runSettledConcurrent } from "../lib/verify-package-core.mjs";
import { VerifierFixture } from "../lib/verifier-fixture.mjs";
import { createVerifierCommands } from "../lib/verify-commands.mjs";

assert.equal(process.platform, "win32");
const [baselinePath, candidatePath] = process.argv.slice(2);
const baseline = await readFile(baselinePath, "utf8");
const candidate = await readFile(candidatePath, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function section(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, start);
  return source.slice(first, last);
}

const groupScript = (source) => [
  section(source, "  const guard =", '  reportStage("Node network guard'),
  section(source, "  const createLauncherProbe =", '  reportStage("PowerShell SDK pipe'),
  section(source, "  const capture = await createLauncherProbe(", '  reportStage("PowerShell literal arguments'),
  section(source, "  const pipelineCapture =", "  const pipelineInputs"),
  "const atomicStart = performance.now();",
  section(source, "  const atomicInput =", '  reportStage("CLI help'),
  "const atomicMs = performance.now() - atomicStart;",
  section(source, "  const sessionHarness", "  const goldenPath"),
  "const goldenPath = join(workspace, 'argv.json'); await writeFile(goldenPath, JSON.stringify(capturedArgs), 'utf8');",
  "const argvStart = performance.now();",
  section(source,
    source.includes('for (const passing of ["", "Legacy"])')
      ? '  for (const passing of ["", "Legacy"])'
      : '  await runSettledConcurrent(["", "Legacy"], 2,',
    '  reportStage("PowerShell session working directory'),
  "return {atomicMs, argvMs: performance.now()-argvStart};",
].join("\n");

for (const [mode, source] of [["baseline",baseline],["candidate",candidate],["candidate",candidate],["baseline",baseline]]) {
  const fixture = await VerifierFixture.open({
    prefix: "rea-portable-probe-comparison-",
    private: false,
  });
  const workspace = fixture.path;
  const directory = join(workspace, "template");
  const node = process.execPath;
  let commands;
  let complete = false;
  try {
    await mkdir(join(directory, "runtime"), { recursive: true });
    await copyFile(new URL("../lib/portable-launcher.ps1", import.meta.url), join(directory, "rea.ps1"));
    await copyFile(new URL("../lib/portable-node-bootstrap.mjs", import.meta.url), join(directory, "runtime", "launch.mjs"));
    commands = await createVerifierCommands({windowsNativeExecutable: node});
    const run = new AsyncFunction("assert", "copyFile", "mkdir", "writeFile", "join", "node", "directory", "workspace", "commands",
      "execute", "runSettledConcurrent", "pinnedDeliveryBudgetBytes", "powershellExecutable", "sample", "performance", groupScript(source));
    const powershellExecutable = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const result = await run(assert, copyFile, mkdir, writeFile, join, node, directory, workspace, commands,
      execute, runSettledConcurrent, 20_480, powershellExecutable, workspace, performance);
    process.stdout.write("PORTABLE_PROBE " + JSON.stringify({mode, ...result, node: process.version}) + "\n");
    complete = true;
  } finally {
    try {
      await commands?.close();
    } finally {
      if (complete) await fixture.release();
      else await fixture.keep("portable probe comparison failed");
    }
  }
}

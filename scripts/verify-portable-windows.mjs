#!/usr/bin/env node

import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseToml } from "smol-toml";
import {
  readPortableManifest,
  verifyPortableContents,
} from "./lib/portable-inventory.mjs";
import {
  executePortableBatchHelp,
  executePortableCommand as execute,
} from "./lib/portable-command.mjs";
import { runSettledConcurrent } from "./lib/verify-package-core.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";

const { values } = parseArgs({
  options: {
    directory: { type: "string" },
    powershell: { type: "string" },
    "localhost-directory": { type: "string" },
  },
});
if (process.platform !== "win32" || !values.directory)
  throw new Error("Use --directory <extracted portable directory> on Windows.");
const directory = resolve(values.directory);
// The delivery budget both adapters are pinned to: the sample's retained
// summary envelope is about 12 KB and its complete analysis Evidence about
// 40 KB, so this pin exercises the summary path on either adapter without
// depending on the default budget.
const pinnedDeliveryBudgetBytes = 20_480;
const reportStage = (stage) =>
  console.error(`[portable verification] ${stage}`);
reportStage("inventory and SHA-256");
const manifest = await readPortableManifest(join(directory, "portable.json"));
await verifyPortableContents(directory, manifest.files);
for (const [packaged, template] of [
  ["rea.ps1", "portable-launcher.ps1"],
  ["runtime/launch.mjs", "portable-node-bootstrap.mjs"],
]) {
  assert.deepEqual(
    await readFile(join(directory, packaged)),
    await readFile(new URL("./lib/" + template, import.meta.url)),
    "Portable launcher must match the checked-out template: " + packaged,
  );
}

// This root is the child's TEMP/TMP, not a private runtime. A private root
// keeps a DELETE handle open and would block the analysis worker from creating
// its own PrivateRuntimeRoot beneath it on Windows.
const fixture = await VerifierFixture.open({
  prefix: "rea-portable-verification-",
  private: false,
});
const workspace = fixture.path;
const node = join(directory, "runtime/node.exe");
// Every verification command runs under this owner, so cleanup and deadlines
// share one lifetime instead of a second runner.
// The inventory above verified this exact node.exe. Launch it by application
// path so literal percent signs in the portable directory never reach cmd.exe.
const commands = await createVerifierCommands({
  windowsNativeExecutable: node,
});
const entry = join(directory, "app/scripts/rea.mjs");
// Node derives the imported entrypoint from a file URL, which canonicalizes UNC hosts.
const registeredEntry = fileURLToPath(pathToFileURL(entry));
let complete = false;
let nodeSocketConnectionsDenied = false;
try {
  const sample = join(workspace, "sample %REA_PORTABLE_PROBE% & !NAME! 中文");
  await mkdir(sample);
  const source = 'export function greet(name) { return "Hello " + name; }\n';
  await writeFile(join(sample, "app.js"), source, "utf8");
  const guard = join(workspace, "network-guard.cjs");
  await writeFile(
    guard,
    'require("node:net").Socket.prototype.connect = function () { throw new Error("Portable verification forbids Node network connections"); };\n',
    "utf8",
  );
  // Remove package managers and host Node from PATH. This guard covers direct
  // Node children only; production analysis workers strip NODE_OPTIONS.
  const environment = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: join(process.env.SystemRoot, "System32"),
    HOME: workspace,
    USERPROFILE: workspace,
    APPDATA: join(workspace, "Roaming"),
    LOCALAPPDATA: join(workspace, "Local"),
    TEMP: workspace,
    TMP: workspace,
    NODE_OPTIONS: `--require "${guard.replaceAll("\\", "/")}"`,
    npm_command: "exec",
    REA_PORTABLE_PROBE: "expanded-probe",
    // Pin the delivery budget so both adapters deterministically deliver the
    // retained-summary view this verification reads. The pin must sit above
    // the summary view and below the complete analysis Evidence; at the
    // documented minimum the summary is withheld too, and the default leaves
    // little margin on the complete side.
    REA_AGENT_RESULT_BUDGET_BYTES: String(pinnedDeliveryBudgetBytes),
    NO_COLOR: "1",
  };
  // Prove the preload actually reaches a child before reporting its protection.
  reportStage("Node network guard negative control");
  await assert.rejects(
    execute(
      commands,
      node,
      ["-e", 'require("node:net").connect(1, "127.0.0.1")'],
      {
        cwd: workspace,
        env: environment,
        timeout: 30_000,
        maxBuffer: 64 * 1024,
      },
    ),
    (cause) =>
      typeof cause?.stderr === "string" &&
      cause.stderr.includes(
        "Portable verification forbids Node network connections",
      ),
  );
  nodeSocketConnectionsDenied = true;
  // Invoke the full script path through inbox Windows PowerShell (including 5.1).
  // The artifact is local test output; bypass policy only in this child process.
  const powershellExecutable =
    values.powershell ??
    join(
      process.env.SystemRoot,
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
  const powershell = async (root, args) =>
    execute(
      commands,
      powershellExecutable,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(root, "rea.ps1"),
        ...args,
      ],
      {
        cwd: workspace,
        env: environment,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
  const launcher = (args) => powershell(directory, args);

  if (values["localhost-directory"] !== undefined) {
    reportStage("localhost alias recovery");
    const alias = resolve(values["localhost-directory"]);
    const prefix = "\\\\localhost\\";
    assert.ok(
      alias.toLowerCase().startsWith(prefix),
      "The negative-control directory must use the localhost UNC alias",
    );
    const rejected = (cause) => {
      assert.equal(cause.code, 1);
      assert.equal(cause.stdout, "");
      assert.match(cause.stderr, /localhost UNC alias/u);
      assert.match(cause.stderr, /actual hostname or a local drive path/u);
      return true;
    };
    // Keep the launcher restriction tied to the bundled runtime's behavior.
    await assert.rejects(
      execute(
        commands,
        join(alias, "runtime/node.exe"),
        [join(alias, "app/scripts/rea.mjs"), "--help"],
        {
          cwd: workspace,
          env: environment,
          timeout: 30_000,
          maxBuffer: 64 * 1024,
        },
      ),
      (cause) => {
        assert.equal(cause.code, 1);
        assert.equal(cause.stdout, "");
        assert.match(cause.stderr, /ERR_INVALID_FILE_URL_PATH/u);
        return true;
      },
    );
    for (const root of new Set([
      alias,
      "\\\\LOCALHOST\\" + alias.slice(prefix.length),
    ])) {
      await assert.rejects(
        executePortableBatchHelp(commands, root, {
          cwd: workspace,
          env: environment,
          timeout: 30_000,
          maxBuffer: 64 * 1024,
        }),
        rejected,
      );
      await assert.rejects(powershell(root, ["--help"]), rejected);
    }
  }

  const runMcpProbe = async (invocation, mode, extraEnv = {}) =>
    JSON.parse(
      (
        await execute(
          commands,
          process.execPath,
          [
            fileURLToPath(
              new URL("./lib/portable-mcp-probe.mjs", import.meta.url),
            ),
            mode,
            JSON.stringify({
              ...invocation,
              ...(mode === "analysis" ? { input_path: sample } : {}),
            }),
          ],
          {
            cwd: process.cwd(),
            env: { ...environment, ...extraEnv },
            timeout: 120_000,
            maxBuffer: 8 * 1024 * 1024,
          },
        )
      ).stdout,
    );
  // Use the shipped launcher unchanged with a controlled child to prove argv,
  // cleared npm context and exit-code forwarding independently of REA.
  const createLauncherProbe = async (name, source) => {
    const probe = join(workspace, name);
    await mkdir(join(probe, "runtime"), { recursive: true });
    await mkdir(join(probe, "app/scripts"), { recursive: true });
    await copyFile(node, join(probe, "runtime/node.exe"));
    await copyFile(
      join(directory, "runtime/launch.mjs"),
      join(probe, "runtime/launch.mjs"),
    );
    await copyFile(join(directory, "rea.ps1"), join(probe, "rea.ps1"));
    await writeFile(join(probe, "app/scripts/rea.mjs"), source, "utf8");
    return probe;
  };

  reportStage("PowerShell SDK pipe probe");
  const sdkProbe = await createLauncherProbe(
    "sdk %REA_PORTABLE_PROBE% & !NAME! 中文",
    `
      import { createInterface } from "node:readline";
      const diagnostic = (event, facts = {}) => {
        console.error(JSON.stringify({ portable_pipe_fixture: { event, ...facts } }));
      };
      diagnostic("fixture_started");
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      process.stdin.once("data", (chunk) => {
        diagnostic("first_input", { bytes: chunk.length, prefix: chunk.subarray(0, 8).toString("hex") });
      });
      let requests = 0;
      input.on("line", (line) => {
        const request = JSON.parse(line);
        if (requests++ < 8) diagnostic("request_received", { method: request.method, id: request.id });
        if (request.id === undefined) return;
        const result = request.method === "initialize"
          ? {
              protocolVersion: request.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "portable-pipe-probe", version: "1.0.0" },
            }
          : request.method === "tools/list"
            ? { tools: [{ name: "pipe_probe", inputSchema: { type: "object" } }] }
          : request.method === "tools/call"
            ? {
                content: [{ type: "text", text: "pipe probe" }],
                structuredContent: {
                  argv: process.argv.slice(2),
                  stdinIsTTY: process.stdin.isTTY === true,
                  stdoutIsTTY: process.stdout.isTTY === true,
                  npmContext: process.env.npm_command !== undefined,
                  preload: process.env.NODE_OPTIONS !== undefined,
                },
              }
            : {};
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n", (error) => {
          if (requests <= 8) diagnostic("response_written", { id: request.id, error: error?.message });
        });
      });
    `,
  );
  const pipeFacts = await runMcpProbe(
    {
      command: powershellExecutable,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(sdkProbe, "rea.ps1"),
        "mcp",
      ],
    },
    "pipe",
    { REA_PORTABLE_LAUNCHER_TRACE: "1" },
  );
  assert.deepEqual(pipeFacts, {
    argv: ["mcp"],
    stdinIsTTY: false,
    stdoutIsTTY: false,
    npmContext: false,
    preload: true,
  });

  const capture = await createLauncherProbe(
    "argv %REA_PORTABLE_PROBE% & !NAME! 中文",
    "process.stdout.write(JSON.stringify({args:process.argv.slice(2),npm:process.env.npm_command??null}));process.exitCode=17;\n",
  );
  const capturedArgs = [
    'text with "quotes" & ^ %REA_PORTABLE_PROBE% !',
    "C:\\has spaces\\",
    "",
    "中文",
    "literal !REA_PORTABLE_PROBE! and %REA_PORTABLE_PROBE%",
    'slash\\"quote',
    "line\nbreak",
    "tab\tvalue",
  ];
  reportStage("PowerShell literal arguments and exit status");
  await assert.rejects(powershell(capture, capturedArgs), (cause) => {
    assert.equal(cause.code, 17);
    assert.deepEqual(JSON.parse(cause.stdout), {
      args: capturedArgs,
      npm: null,
    });
    assert.equal(cause.stderr, "");
    return true;
  });
  reportStage("PowerShell pipeline input");
  const pipelineCapture = await createLauncherProbe(
    "stdin %REA_PORTABLE_PROBE% & !NAME! 中文",
    "import { readFileSync } from 'node:fs';const args=process.argv.slice(2);const stdin=readFileSync(0,'utf8').trim();process.stdout.write(JSON.stringify({args,npm:process.env.npm_command??null,stdin}));process.exitCode=17;\n",
  );
  const runPipelineProbe = async (name, source) => {
    const pipelineScript = join(workspace, `portable-pipeline-${name}.ps1`);
    await writeFile(
      pipelineScript,
      `\uFEFF${source}\nexit $LASTEXITCODE\n`,
      "utf8",
    );
    let observed = null;
    await assert.rejects(
      execute(
        commands,
        powershellExecutable,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          pipelineScript,
        ],
        {
          cwd: workspace,
          env: environment,
          timeout: 120_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      ),
      (cause) => {
        assert.equal(cause.code, 17);
        observed = JSON.parse(cause.stdout);
        return true;
      },
    );
    assert.notEqual(observed, null);
    return observed;
  };
  const quotedProbe = pipelineCapture.replaceAll("'", "''");
  const pipelineInputs = [
    {
      name: "single",
      expression: "'from-pipeline'",
      expected: "from-pipeline",
    },
    { name: "empty", expression: "@()", expected: "" },
    {
      name: "unicode",
      expression: "@('first-中文', 'second-é')",
      expected: "first-中文\r\nsecond-é",
    },
    { name: "falsy", expression: "@(0, $false)", expected: "0\r\nFalse" },
  ];
  // Each input has a separate script and child under the same verifier owner.
  await runSettledConcurrent(
    pipelineInputs,
    2,
    async ({ name, expression, expected }) => {
      const observed = await runPipelineProbe(
        name,
        `${expression} | & '${quotedProbe}\\rea.ps1' inspect -`,
      );
      assert.deepEqual(observed, {
        args: ["inspect", "-"],
        npm: null,
        stdin: expected,
      });
    },
  );
  const atomicInput = "Write-Output -NoEnumerate @('first-中文', 'second-é')";
  const direct = await runPipelineProbe(
    "atomic-direct",
    `$OutputEncoding = [Text.UTF8Encoding]::new($false)\n${atomicInput} | & '${quotedProbe}\\runtime\\node.exe' '${quotedProbe}\\runtime\\launch.mjs' inspect -`,
  );
  const wrapped = await runPipelineProbe(
    "atomic-wrapper",
    `${atomicInput} | & '${quotedProbe}\\rea.ps1' inspect -`,
  );
  assert.deepEqual(wrapped, direct);
  reportStage("CLI help and offline setup/doctor");
  assert.match(
    (
      await executePortableBatchHelp(commands, directory, {
        cwd: workspace,
        env: environment,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      })
    ).stdout,
    /analyze-javascript-application/u,
  );
  assert.match(
    (await launcher(["--help"])).stdout,
    /analyze-javascript-application/u,
  );
  const planned = JSON.parse(
    (await launcher(["setup", "--client", "codex", "--dry-run", "--json"]))
      .stdout,
  );
  assert.equal(planned.status, "planned");
  const setupArgs = ["setup", "--client", "codex", "--yes", "--json"];
  const setup = JSON.parse((await launcher(setupArgs)).stdout);
  assert.equal(setup.status, "ready");
  const registration = parseToml(
    await readFile(join(workspace, ".codex/config.toml"), "utf8"),
  ).mcp_servers.rea;
  assert.equal(registration.command, node);
  assert.deepEqual(registration.args, [registeredEntry, "mcp"]);
  const doctor = JSON.parse(
    (await launcher(["doctor", "--client", "codex", "--skill", "--json"]))
      .stdout,
  );
  assert.equal(doctor.healthy, true);
  assert.equal(doctor.scope.mode, "explicit");
  assert.deepEqual(doctor.scope.clients, ["codex"]);
  assert.equal(doctor.scope.skill, true);
  assert.equal(doctor.identity.skill.state, "aligned");
  assert.equal(
    `v${doctor.checks.find(({ name }) => name === "node")?.details?.version}`,
    manifest.runtime.version,
  );
  assert.equal(
    doctor.identity.registrations.find(({ client }) => client === "codex")
      ?.state,
    "aligned",
  );
  // A registration that still names a previous bundle is the moved-directory
  // failure: setup must repair it or refuse, never report ready against it.
  reportStage("moved registration detection");
  const configPath = join(workspace, ".codex/config.toml");
  const registeredConfig = await readFile(configPath, "utf8");
  const previousNode = join(workspace, "previous-bundle/runtime/node.exe");
  const previousEntry = join(workspace, "previous-bundle/app/scripts/rea.mjs");
  await writeFile(
    configPath,
    `[mcp_servers.rea]\ncommand = ${JSON.stringify(previousNode)}\nargs = [${JSON.stringify(previousEntry)}, "mcp"]\n`,
    "utf8",
  );
  let afterMove;
  try {
    afterMove = JSON.parse((await launcher(setupArgs)).stdout);
  } catch (cause) {
    // A refused setup reports its plan; keep the captured JSON, if any.
    const captured =
      typeof cause === "object" && cause !== null && "stdout" in cause
        ? String(cause.stdout)
        : "";
    if (captured.trim() === "") throw cause;
    afterMove = JSON.parse(captured);
  }
  const movedRegistration = parseToml(await readFile(configPath, "utf8"))
    .mcp_servers.rea;
  if (afterMove.status === "ready")
    assert.equal(
      movedRegistration.command,
      node,
      "Setup cannot report ready while the registration names a previous bundle",
    );
  else
    assert.equal(
      movedRegistration.command,
      previousNode,
      "A refused setup must leave the previous registration unchanged",
    );
  await writeFile(configPath, registeredConfig, "utf8");
  const repeated = JSON.parse((await launcher(setupArgs)).stdout);
  assert.equal(repeated.status, "ready");
  assert.deepEqual(repeated.plannedActions, []);
  assert.deepEqual(repeated.appliedActions, []);
  const cli = JSON.parse(
    (await launcher(["analyze-javascript-application", sample, "--json"]))
      .stdout,
  );
  // The pinned budget makes the CLI deliver the analysis as a retained
  // Evidence view; the view's own operation and the parent it names prove
  // which analysis produced it, and the statistics prove it examined the
  // sample rather than merely projecting an empty view.
  assert.ok(
    cli.summary,
    "The pinned delivery budget must yield the retained-summary envelope {summary, delivery}",
  );
  assert.equal(cli.summary.operation, "inspect_analysis_view");
  assert.equal(cli.delivery?.kind, "agent-budget-summary");
  // Proves the pinned seed reached the child; without it the shape above is
  // incidental to the default budget.
  assert.equal(cli.delivery?.budget_bytes, pinnedDeliveryBudgetBytes);
  assert.equal(
    cli.summary.normalized_result.parent_operation,
    "analyze_javascript_application",
  );
  assert.equal(
    cli.summary.normalized_result.summary.statistics.parsed_javascript_files,
    1,
  );
  const sessionHarness = join(workspace, "powershell-session.ps1");
  await writeFile(
    sessionHarness,
    `param([string]$Launcher, [string]$Sample, [string]$Mode, [string]$Passing)
$ErrorActionPreference = 'Stop'
if ($Passing) { $PSNativeCommandArgumentPassing = $Passing }
if ($Mode -eq 'argv') {
  $golden = Get-Content -LiteralPath $Sample -Raw -Encoding UTF8 | ConvertFrom-Json
  $beforeEncoding = [Console]::OutputEncoding.CodePage
  $beforeNpm = $env:npm_command
  $captured = & $Launcher @golden
  if ($LASTEXITCODE -ne 17) { throw 'Captured exit code changed' }
  if ($env:npm_command -ne $beforeNpm) { throw 'Caller npm context changed' }
  if ([Console]::OutputEncoding.CodePage -ne $beforeEncoding) { throw 'Caller encoding changed' }
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::Out.WriteLine(($captured | ConvertFrom-Json | ConvertTo-Json -Compress))
  exit 0
}

Set-Location -LiteralPath $Sample
if ($Mode -eq 'relative') {
  & $Launcher analyze-javascript-application . --json
  exit $LASTEXITCODE
}
$captured = & $Launcher doctor --client codex --skill --json
if ($LASTEXITCODE -ne 0) { throw 'Captured doctor failed' }
if (@($captured).Count -eq 0) { throw 'PowerShell did not capture doctor output' }
$doctor = $captured | ConvertFrom-Json
if (-not $doctor.healthy) { throw 'Captured doctor was not healthy' }
$piped = & $Launcher doctor --client codex --skill --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $piped.healthy) { throw 'Piped doctor failed' }
[Console]::Out.WriteLine((@{ captured = $doctor.healthy; piped = $piped.healthy } | ConvertTo-Json -Compress))
`,
    "utf8",
  );
  const sessionPowerShell = (
    mode,
    root = directory,
    input = sample,
    passing = "",
  ) =>
    execute(
      commands,
      powershellExecutable,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        sessionHarness,
        join(root, "rea.ps1"),
        input,
        mode,
        passing,
      ],
      {
        cwd: workspace,
        env: environment,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
  const goldenPath = join(workspace, "argv.json");
  await writeFile(goldenPath, JSON.stringify(capturedArgs), "utf8");
  for (const passing of ["", "Legacy"]) {
    assert.deepEqual(
      JSON.parse(
        (await sessionPowerShell("argv", capture, goldenPath, passing)).stdout,
      ),
      { args: capturedArgs, npm: null },
    );
  }
  reportStage("PowerShell session working directory and output capture");
  const relative = JSON.parse((await sessionPowerShell("relative")).stdout);
  // Both invocations deliver the analysis as an Evidence view; compare the
  // view itself, not the envelope, so a missing field cannot pass vacuously.
  assert.ok(relative.summary?.normalized_result);
  assert.deepEqual(
    relative.summary.normalized_result,
    cli.summary.normalized_result,
  );
  assert.deepEqual(JSON.parse((await sessionPowerShell("capture")).stdout), {
    captured: true,
    piped: true,
  });
  for (const invocation of [
    { command: node, args: [entry, "mcp"] },
    ...["mcp", "--mcp"].map((mode) => ({
      command: powershellExecutable,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(directory, "rea.ps1"),
        mode,
      ],
    })),
  ]) {
    reportStage(`MCP ${invocation.command} ${invocation.args.at(-1)}`);
    const payload = await runMcpProbe(invocation, "analysis");
    assert.ok(payload.summary);
    assert.equal(payload.summary.operation, "inspect_analysis_view");
    assert.equal(payload.delivery?.kind, "agent-budget-summary");
    // The MCP child is spawned by a different path, so prove the seed
    // reached it too; without this the summary shape would still pass on
    // the default budget and hide a regression.
    assert.equal(payload.delivery?.budget_bytes, pinnedDeliveryBudgetBytes);
    assert.equal(
      payload.summary.normalized_result.parent_operation,
      "analyze_javascript_application",
    );
    assert.deepEqual(
      payload.summary.normalized_result,
      cli.summary.normalized_result,
    );
  }
  assert.equal(await readFile(join(sample, "app.js"), "utf8"), source);
  reportStage("offline uninstall and cleanup");
  const uninstalled = JSON.parse(
    (await launcher(["uninstall", "--json"])).stdout,
  );
  assert.equal(uninstalled.status, "complete");
  for (const name of ["codex", "skill"])
    assert.equal(
      uninstalled.items.find((item) => item.name === name)?.status,
      "removed",
      `Portable uninstall must remove ${name}`,
    );
  const config = parseToml(
    await readFile(join(workspace, ".codex/config.toml"), "utf8"),
  );
  assert.equal(config.mcp_servers?.rea, undefined);
  await assert.rejects(
    readFile(
      join(workspace, ".agents/skills/reverse-engineer-anything/SKILL.md"),
    ),
    { code: "ENOENT" },
    "Portable uninstall must remove the installed skill manifest",
  );
  complete = true;
} finally {
  try {
    await commands.close();
  } finally {
    if (complete) await fixture.release();
    else await fixture.keep("portable verification did not complete");
  }
}
console.log(
  JSON.stringify({
    ok: true,
    directory,
    files: manifest.files.length,
    cli: true,
    mcp: true,
    offlineDoctor: true,
    directNodeSocketConnections: nodeSocketConnectionsDenied
      ? "denied"
      : "unverified",
    workerRuntime: "process.execPath (source-derived)",
    externalProviders: "not exercised",
  }),
);

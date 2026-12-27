import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, realpath, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { resolveJadxConfigurationInputs } from "../../../dist/android/JadxConfiguration.js";
import { HOST_PLATFORM } from "../../../dist/platform/HostPlatform.js";
import { validateVerifierJadxConfiguration } from "../../lib/jadx-configuration-inspection.mjs";
import { createOwnedMcpStdioTransport } from "../../lib/owned-mcp-stdio.mjs";
import { withVerifierCleanup } from "../../lib/verifier-cleanup.mjs";
import {
  createWindowsOwnedCommand,
  loadWindowsOwnedProcessClass,
  superviseWindowsOwnedProcess,
} from "../../lib/windows-owned-command.mjs";
import { verifyWindowsGuardianIsolation } from "./windows-guardian-isolation.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../lib/verifier-fixture.mjs";
import {
  completeEvidenceCliArguments,
  completeEvidenceClient,
} from "../../lib/complete-evidence.mjs";

export async function verifyWindowsAndroidLifecycle(options) {
  assert.equal(process.platform, "win32");
  await verifyJavaSelection(options.environment);
  const cancellation = await withJavaObserver((observer) =>
    verifyMcp(options, "cancel", observer),
  );
  await withJavaObserver((observer) =>
    verifyMcp(options, "disconnect", observer),
  );
  const abruptWorkspaceRemoved = await withJavaObserver((observer) =>
    verifyCliOwnerExit(options, observer),
  );
  await verifyWindowsGuardianIsolation();
  return {
    mcp_cancelled_engine_exited: true,
    mcp_cancelled_workspace_removed: true,
    mcp_ping_and_next_call: true,
    mcp_disconnect_engine_exited: true,
    cli_abrupt_owner_exit_engine_exited: true,
    cli_abrupt_owner_exit_workspace_cleanup: abruptWorkspaceRemoved,
    guardian_two_owner_isolation: true,
    observed_resources: cancellation,
    java_home_and_quoted_case_insensitive_path: true,
  };
}

async function verifyJavaSelection(environment) {
  const selected = await resolveJadxConfigurationInputs(
    environment,
    "inspect_android_package",
    HOST_PLATFORM,
  );
  await validateVerifierJadxConfiguration(
    selected,
    environment,
    "inspect_android_package",
  );
  const rootFixture = await VerifierFixture.open({
    prefix: "rea-windows-java-selection-",
    private: false,
  });
  const alias = join(rootFixture.path, "JDK 路径 with spaces");
  rootFixture.releaseAfter(() =>
    unlink(alias).catch((cause) => {
      if (cause.code !== "ENOENT") throw cause;
    }),
  );
  const pathEnvironment = Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) => !["path", "java_home"].includes(key.toLowerCase()),
    ),
  );
  await withVerifierFixture(rootFixture, async () => {
    await symlink(dirname(selected.java), alias, "junction");
    pathEnvironment.Path = `"${alias}"`;
    const onPath = await resolveJadxConfigurationInputs(
      pathEnvironment,
      "inspect_android_package",
      HOST_PLATFORM,
    );
    await validateVerifierJadxConfiguration(
      onPath,
      pathEnvironment,
      "inspect_android_package",
    );
    assert.equal(onPath.java, await realpath(selected.java));
    console.log(
      "PASS Windows JAVA_HOME and quoted Unicode/space Path selection",
    );
  });
}

async function verifyMcp(
  { entrypoint, environment, path, repository },
  mode,
  observer,
) {
  const baseline = await runtimeRoots();
  const transport = await createOwnedMcpStdioTransport({
    command: process.execPath,
    arguments: [entrypoint, "mcp"],
    cwd: repository,
    hostEnvironment: environment,
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
    gracefulInputCloseMs: 180000,
  });
  const stderr = () => transport.diagnostics()?.stderr ?? "";
  const client = completeEvidenceClient(
    new Client({
      name: `rea-windows-android-${mode}`,
      version: "1",
    }),
  );
  return withVerifierCleanup(async () => {
    await client.connect(transport);
    const pid = transport.pid;
    assert.ok(pid !== null);
    const controller = new AbortController();
    const pending = client
      .callTool(
        {
          name: "inspect_android_package",
          arguments: { detail: "complete", path },
        },
        { timeout: 150000, signal: controller.signal },
      )
      .then(
        (response) => ({ response }),
        (error) => ({ error }),
      );
    const resources = await observer.acquire(pid);
    if (mode === "cancel") controller.abort();
    else await client.close();
    const outcome = await deadline(pending, 15000);
    assert.ok("error" in outcome, "Cancelled request published a success");
    await observer.verifyExit();
    await waitFor(
      async () => {
        const remaining = await runtimeRoots();
        return remaining.every((root) => baseline.includes(root));
      },
      15000,
      () => "Owned Android workspace remained after cleanup",
    );
    if (mode === "cancel") {
      await waitFor(
        () => stderr().includes('"status":"error"'),
        15000,
        () => `Server did not finish the cancelled request: ${stderr()}`,
      );
      assert.ok(
        !stderr().includes('"status":"ok"'),
        "Cancelled operation was logged successful",
      );
      await client.ping();
      const next = await client.callTool(
        {
          name: "inspect_android_package",
          arguments: { detail: "complete", path },
        },
        { timeout: 150000 },
      );
      assert.notEqual(next.isError, true, JSON.stringify(next));
      assert.ok(next.structuredContent?.evidence_id);
    }
    console.log(
      `PASS Windows MCP ${mode}: real Java exit and workspace cleanup`,
    );
    return resources;
  }, [() => client.close(), () => transport.close()]);
}

async function verifyCliOwnerExit(
  { entrypoint, environment, path, repository },
  observer,
) {
  const baseline = new Set(await runtimeRoots());
  const child = spawn(
    process.execPath,
    [
      entrypoint,
      ...(await completeEvidenceCliArguments([
        "inspect-android-package",
        path,
        "--format",
        "json",
      ])),
    ],
    { cwd: repository, env: environment, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output = (output + chunk.toString()).slice(-65536);
  });
  child.stderr.resume();
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.ok(child.pid !== undefined);
  try {
    await observer.acquire(child.pid);
    assert.equal(child.kill(), true);
    await deadline(exited, 15000);
    await observer.verifyExit();
    assert.equal(output, "", "Aborted CLI published successful Evidence");
    const created = (await runtimeRoots()).filter(
      (name) => !baseline.has(name),
    );
    assert.ok(
      created.length <= 1,
      "Concurrent Android workspaces make abrupt cleanup observation ambiguous",
    );
    if (created.length === 0) {
      console.log(
        "PASS Windows CLI abrupt owner exit: real Java job and workspace cleanup",
      );
      return true;
    }
    const ownedName = created[0];
    try {
      await waitFor(
        async () => !(await runtimeRoots()).includes(ownedName),
        5000,
        () => "Android workspace remained after abrupt owner exit",
      );
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        cause.message !== "Android workspace remained after abrupt owner exit"
      )
        throw cause;
    }
    const removed = !(await runtimeRoots()).includes(ownedName);
    console.log(
      removed
        ? "PASS Windows CLI abrupt owner exit: real Java job and workspace cleanup"
        : "OBSERVED Windows CLI abrupt owner exit: Java job cleaned, workspace residue remains",
    );
    return removed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await deadline(exited, 15000);
  }
}

function startJavaObserver(WindowsOwnedProcess) {
  const source = `
    $ErrorActionPreference='Stop'
    # Like verify-windows-native, keep module autoloading out of the timed observer.
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $age=[int]([DateTime]::Now - [Diagnostics.Process]::GetCurrentProcess().StartTime).TotalMilliseconds
    [Console]::Error.WriteLine('java-observer: process-uptime ' + $age + 'ms')
    $query=[System.Management.ManagementObjectSearcher]::new('SELECT ProcessId FROM Win32_Process WHERE ProcessId = ' + $PID)
    $owner=$null; $java=$null
    try {
      $self=$query.Get()
      try {
        if ($self.Count -ne 1) { throw 'Cannot observe the verifier process' }
      } finally { $self.Dispose() }
      [Console]::Error.WriteLine('java-observer: self-query ' + $clock.ElapsedMilliseconds + 'ms')
      [Console]::Out.WriteLine('ready')
      $ownerPid=[int][Console]::ReadLine()
      if ($ownerPid -le 0) { throw 'Missing REA owner' }
      $owner=[Diagnostics.Process]::GetProcessById($ownerPid)
      $null=$owner.Handle; $ownerStart=$owner.StartTime
      $query.Query.QueryString='SELECT Name, CommandLine, ProcessId, CreationDate FROM Win32_Process WHERE ParentProcessId = ' + $ownerPid
      $deadline=[DateTime]::UtcNow.AddSeconds(45)
      while ([DateTime]::UtcNow -lt $deadline) {
        if ($owner.HasExited) { throw 'REA owner exited before Java acquisition' }
        $rows=$query.Get()
        try {
          foreach ($row in $rows) {
            if ($row.Name -ne 'java.exe' -or $row.CommandLine -notlike '*ReaJadxBridge.java*') { continue }
            $candidate=[Diagnostics.Process]::GetProcessById($row.ProcessId)
            try {
              $null=$candidate.Handle
              $created=[System.Management.ManagementDateTimeConverter]::ToDateTime($row.CreationDate)
              $sameCreation=$candidate.StartTime.ToUniversalTime().ToString('yyyyMMddHHmmssffffff') -eq $created.ToUniversalTime().ToString('yyyyMMddHHmmssffffff')
              if (!$sameCreation -or $candidate.StartTime -lt $ownerStart -or $candidate.HasExited) { continue }
              $java=$candidate
              $resourceArgs=foreach ($arg in [regex]::Matches($row.CommandLine,'-Xmx[0-9]+m|-XX:ActiveProcessorCount=[0-9]+')) { '"' + $arg.Value + '"' }
              [Console]::Out.WriteLine('{"affinity":' + [int64]$java.ProcessorAffinity + ',"priority":"' + $java.PriorityClass + '","jvm_arguments":[' + ($resourceArgs -join ',') + ']}')
              break
            } finally { if ($null -eq $java) { $candidate.Dispose() } }
          }
        } finally { $rows.Dispose() }
        if ($null -ne $java) { break }
        [Threading.Thread]::Sleep(100)
      }
      if ($null -eq $java) { throw 'No real owned Java engine was acquired' }
      $null=[Console]::ReadLine()
      if (!$java.WaitForExit(15000) -or !$java.HasExited) { throw 'Retained Java process did not exit' }
      [Console]::Out.WriteLine('{"exited":true}')
    } finally {
      if ($null -ne $java) { $java.Dispose() }
      if ($null -ne $owner) { $owner.Dispose() }
      $query.Dispose()
    }
  `;
  return createWindowsOwnedCommand({
    WindowsOwnedProcess,
    command: join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    arguments: ["-NoProfile", "-NonInteractive", "-Command", source],
    cwd: process.cwd(),
    environment: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key.toLowerCase() !== "psmodulepath",
      ),
    ),
    stdin: "pipe",
  });
}

export async function withJavaObserver(verify) {
  const WindowsOwnedProcess = await loadWindowsOwnedProcessClass();
  const started = performance.now();
  const observer = startJavaObserver(WindowsOwnedProcess);
  const supervision = superviseWindowsOwnedProcess(observer);
  let stdout = "";
  let stderr = "";
  observer.stdout.on("data", (chunk) => {
    stdout = (stdout + chunk.toString()).slice(-65536);
  });
  observer.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-65536);
  });
  let result;
  let reported = false;
  const exited = supervision.finished.then(
    (value) => (result = { ok: true, value }),
    (error) => (result = { ok: false, error }),
  );
  const observerStatus = () => {
    if (result?.ok === false && !reported) {
      reported = true;
      throw result.error;
    }
    return result?.value;
  };
  const waitForExit = async () => {
    await deadline(exited, 20000);
    return observerStatus();
  };
  const readLine = async (phase) => {
    await waitFor(
      () => stdout.includes("\n") || result !== undefined,
      50_000 - (performance.now() - started),
      () => `Java process observer timed out during ${phase}`,
    );
    observerStatus();
    const end = stdout.indexOf("\n");
    assert.ok(
      end >= 0,
      `Java process observer exited during ${phase}: ${stderr}`,
    );
    const line = stdout.slice(0, end).trim();
    stdout = stdout.slice(end + 1);
    return line;
  };
  return withVerifierCleanup(async () => {
    assert.equal(await readLine("startup"), "ready");
    const startup = Math.round(performance.now() - started);
    console.log(`Windows Java observer ready in ${startup} ms`);
    return verify({
      async acquire(ownerPid) {
        assert.ok(Number.isSafeInteger(ownerPid) && ownerPid > 0);
        observer.stdin.write(`${ownerPid}\n`);
        return JSON.parse(await readLine("handle acquisition"));
      },
      async verifyExit() {
        observer.stdin.end("verify\n");
        const status = await waitForExit();
        assert.equal(status.code, 0, stderr);
        assert.equal(JSON.parse(stdout.trim()).exited, true);
      },
    });
  }, [
    async () => {
      supervision.requestCleanup();
      await waitForExit();
      for (const timing of stderr.match(/java-observer: [a-z-]+ [0-9]+ms/g) ??
        []) {
        console.log(timing);
      }
    },
  ]);
}

async function runtimeRoots() {
  return (await readdir(tmpdir())).filter((name) =>
    name.startsWith("rea-android-"),
  );
}

async function waitFor(predicate, milliseconds, message) {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(message());
}

async function deadline(promise, milliseconds) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Windows lifecycle deadline exceeded")),
        milliseconds,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

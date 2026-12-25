#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  readdir,
  rm,
  symlink,
  writeFile,
  open,
} from "node:fs/promises";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { sha256File } from "./lib/verifier-file-sha256.mjs";
import { verifyWindowsProtocolInput } from "./lib/windows-protocol-input.mjs";
import { verifyWindowsJobMemoryLimit } from "./lib/windows-job-memory-limit.mjs";
import { verifyVolumeRootAppendLease } from "./lib/windows-volume-root-append-lease.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";

if (process.platform !== "win32")
  throw new Error(
    "Windows native conformance requires a real Windows x64 host.",
  );
const packageRoot = resolve(process.argv[2] ?? ".");
const { quoteWindowsProcessArgument: quote } = await import(
  pathToFileURL(join(packageRoot, "dist/windows/WindowsOwnedProcess.js"))
);
const { requireWindowsNativeAuthority } = await import(
  pathToFileURL(join(packageRoot, "dist/windows/WindowsNativeLoader.js"))
);
const native = requireWindowsNativeAuthority();
const { WindowsPrivateRuntime, windowsPrivateRuntime } = await import(
  pathToFileURL(join(packageRoot, "dist/windows/WindowsPrivateRuntime.js"))
);
const { ghidraSessionRoot } = await import(
  pathToFileURL(join(packageRoot, "dist/ghidra/GhidraSessionRoot.js"))
);
const { PrivateRuntimeRoot } = await import(
  pathToFileURL(join(packageRoot, "dist/process/PrivateRuntimeRoot.js"))
);
const { PrivateRuntimeRootUnavailableError } = await import(
  pathToFileURL(
    join(packageRoot, "dist/domain/privateRuntimeRootUnavailableError.js"),
  )
);
const fixture = await VerifierFixture.open({
  prefix: "rea-native-conformance-",
  private: false,
});
const workspace = fixture.path;
const windowsPowerShellEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => name.toLowerCase() !== "psmodulepath",
  ),
);
const windowsPowerShellObserverTimeoutMs = 60_000;
const windowsPowerShellArguments = (script) => [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  script,
];
const windowsPowerShellObserverPrelude = String.raw`
  $ErrorActionPreference = 'Stop'
  function Format-JsonBoolean([bool]$value) { if ($value) { 'true' } else { 'false' } }
`;
const observeWithWindowsPowerShell = (script, observerEnvironment) =>
  execFileSync(
    "powershell.exe",
    windowsPowerShellArguments(windowsPowerShellObserverPrelude + script),
    {
      encoding: "utf8",
      timeout: windowsPowerShellObserverTimeoutMs,
      windowsHide: true,
      env: { ...windowsPowerShellEnvironment, ...observerEnvironment },
    },
  );
const privateRuntimeAclObserver = String.raw`
  $clock = [Diagnostics.Stopwatch]::StartNew()
  function Trace-AclPhase([string]$phase) {
    [Console]::Error.WriteLine('private-runtime-acl: ' + $phase + ' ' + $clock.ElapsedMilliseconds + 'ms')
  }
  Trace-AclPhase 'started'
  # Separates powershell.exe startup from the observation itself.
  [Console]::Error.WriteLine('private-runtime-acl: process-uptime ' + [int]([DateTime]::Now - [Diagnostics.Process]::GetCurrentProcess().StartTime).TotalMilliseconds + 'ms')
  $p = $env:REA_TEST_PRIVATE_RUNTIME_PATH
  $sid = [Security.Principal.SecurityIdentifier]
  $a = [Security.AccessControl.DirectorySecurity]::new($p, [Security.AccessControl.AccessControlSections]'Access, Owner')
  Trace-AclPhase 'acl-read'
  $u = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $owner = $a.GetOwner($sid)
  if ($owner -isnot $sid) { throw 'ACL owner observation must stay in SID form' }
  Trace-AclPhase 'owner-sid-read'
  $rules = $a.GetAccessRules($true, $true, $sid)
  $trusteesOnlyUserAndSystem = $true
  foreach ($rule in $rules) {
    $trustee = $rule.IdentityReference
    if ($trustee -isnot $sid) { throw 'ACL rule observation must stay in SID form' }
    if ($trustee.Value -ne $u.Value -and $trustee.Value -ne 'S-1-5-18') { $trusteesOnlyUserAndSystem = $false }
  }
  Trace-AclPhase 'rule-sids-read'
  [IO.File]::SetAttributes($p, [IO.FileAttributes]([int][IO.File]::GetAttributes($p) -bor 1))
  Trace-AclPhase 'readonly-set'
  [Console]::Out.Write(
    '{"protected":' + (Format-JsonBoolean $a.AreAccessRulesProtected) +
    ',"ownerMatchesUser":' + (Format-JsonBoolean ($owner.Value -eq $u.Value)) +
    ',"trusteesOnlyUserAndSystem":' + (Format-JsonBoolean $trusteesOnlyUserAndSystem) +
    ',"count":' + $rules.Count +
    ',"rootReadonly":' + (Format-JsonBoolean (([int][IO.File]::GetAttributes($p) -band 1) -ne 0)) + '}')
  Trace-AclPhase 'complete'
`;
assert.doesNotMatch(
  privateRuntimeAclObserver,
  /Get-Acl|\.Access\b|NTAccount|\.Translate\b/u,
  "The private-runtime ACL observer must read only SID forms.",
);
const environment = Object.entries(process.env)
  .filter(([, value]) => value !== undefined)
  .map(([key, value]) => `${key}=${value}`);
const delay = () => new Promise((resolve) => setTimeout(resolve, 25));
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );
const startDeleteSharingDeniedReader = async (path) => {
  const child = spawn(
    "powershell.exe",
    windowsPowerShellArguments(
      "$ErrorActionPreference = 'Stop'; " +
        "$stream = [IO.File]::Open($env:REA_CLEANUP_HELD_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); " +
        "try { [Console]::WriteLine('ready'); [void][Console]::In.ReadLine() } " +
        "finally { $stream.Dispose() }",
    ),
    {
      env: { ...windowsPowerShellEnvironment, REA_CLEANUP_HELD_PATH: path },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const closed = once(child, "close");
  void closed.catch(() => undefined);
  try {
    const [ready] = await once(child.stdout, "data", {
      signal: AbortSignal.timeout(windowsPowerShellObserverTimeoutMs),
    });
    assert.equal(String(ready).trim(), "ready");
  } catch (cause) {
    try {
      child.kill();
      await closed;
    } catch (cleanupCause) {
      throw new AggregateError(
        [cause, cleanupCause],
        "Reader startup and child cleanup failed",
        { cause },
      );
    }
    throw cause;
  }
  return { child, closed };
};
const stopDeleteSharingDeniedReader = async ({ child, closed }) => {
  child.kill();
  await closed;
};
const live = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const launch = (arguments_) =>
  native.call("process_spawn", [
    process.execPath,
    [process.execPath, ...arguments_].map(quote).join(" "),
    workspace,
    environment,
  ]);
const wait = async (child) => {
  let output = "";
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = native.call("process_poll", [child.handle]);
    output += state.stdout.toString();
    if (
      state.exitCode !== null &&
      state.activeProcesses === 0 &&
      state.stdoutEnded &&
      state.stderrEnded
    )
      return { ...state, output };
    await delay();
  }
  throw new Error("Owned job did not settle within the fixture deadline.");
};
const report = { ok: false, artifact: "verified", controls: {}, processes: {} };
await withVerifierFixture(fixture, async () => {
  try {
    const renamedHost = join(workspace, "rea-renamed-node.exe");
    const renamedHostFixture = join(workspace, "renamed-host.mjs");
    const loaderUrl = pathToFileURL(
      join(packageRoot, "dist/windows/WindowsNativeLoader.js"),
    ).href;
    await copyFile(process.execPath, renamedHost);
    await writeFile(
      renamedHostFixture,
      `import {basename} from 'node:path';
import {requireWindowsNativeAuthority} from ${JSON.stringify(loaderUrl)};
const {inspection}=requireWindowsNativeAuthority();
process.stdout.write(JSON.stringify({executable:basename(process.execPath),abiVersion:inspection.abiVersion}));\n`,
    );
    const renamedHostResult = execFileSync(renamedHost, [renamedHostFixture], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    assert.deepEqual(JSON.parse(renamedHostResult), {
      executable: "rea-renamed-node.exe",
      abiVersion: 1,
    });
    report.controls.renamedHostNodeApi = true;
    const projectionRoot = join(
      homedir(),
      ".rea",
      "cache",
      "native",
      "windows",
    );
    assert.equal(
      native.call("cutter_bridge_verify_directory", [projectionRoot])
        .privateDacl,
      true,
    );
    const addonName = "rea-windows-x64.node";
    const addonDigest = await sha256File(
      join(packageRoot, "native", "windows", "build", addonName),
    );
    assert.equal(
      native.imagePath,
      join(projectionRoot, addonDigest, addonName),
    );
    assert.equal(await sha256File(native.imagePath), addonDigest);
    report.controls.nativeProjectionRootPrivate = true;
    const commands = await createVerifierCommands();
    fixture.releaseAfter(() => commands.close());
    const runWorker = (name, request, addonIdentity) => {
      const worker = join(packageRoot, "scripts", name);
      const payload = { addonPath: native.imagePath, addonIdentity, request };
      return commands.exec(process.execPath, [worker], {
        stdin: Buffer.from(`${JSON.stringify(payload)}\n`),
        timeout: 60_000,
        windowsHide: true,
      });
    };
    const workerRefusal = async (name, addonIdentity) => {
      try {
        await runWorker(name, {}, addonIdentity);
      } catch (cause) {
        if (cause?.name !== "VerifierCommandExitError" || cause.code !== 1)
          throw cause;
        return cause.snapshot.stderr.text;
      }
      assert.fail(`${name} unexpectedly accepted the request`);
    };
    const sampled = await runWorker(
      "windows-process-sample-worker.mjs",
      {
        pid: process.pid,
        executable: process.execPath,
        sha256: await sha256File(process.execPath),
        include_threads: false,
        include_modules: false,
        max_threads: 1,
        max_modules: 1,
      },
      native.imageIdentity,
    );
    assert.equal(JSON.parse(sampled.stdout).ok, true);
    const observed = await workerRefusal(
      "windows-native-ui-worker.mjs",
      native.imageIdentity,
    );
    assert.doesNotMatch(observed, /other than the verified one/u);
    report.controls.workersRetainVerifiedImageIdentity = true;
    const foreignIdentity = {
      ...native.imageIdentity,
      fileId:
        native.imageIdentity.fileId === "0".repeat(32)
          ? "1".repeat(32)
          : "0".repeat(32),
    };
    for (const worker of [
      "windows-process-sample-worker.mjs",
      "windows-native-ui-worker.mjs",
    ]) {
      const refused = await workerRefusal(worker, foreignIdentity);
      assert.match(refused, /other than the verified one/u);
    }
    report.controls.workersRefuseForeignImageIdentity = true;
    const junctionHome = join(workspace, "projection-junction-home");
    const junctionTarget = join(workspace, "projection-junction-target");
    await mkdir(junctionHome);
    await mkdir(junctionTarget);
    await symlink(junctionTarget, join(junctionHome, ".rea"), "junction");
    const refusedLoad = await commands.exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {requireWindowsNativeAuthority} from ${JSON.stringify(loaderUrl)};
try { requireWindowsNativeAuthority(); process.stdout.write("loaded"); }
catch (cause) { process.stdout.write(cause.failureStage + " " + cause.retryable); }`,
      ],
      {
        env: { ...process.env, USERPROFILE: junctionHome, HOME: junctionHome },
        timeout: 60_000,
        windowsHide: true,
      },
    );
    assert.equal(refusedLoad.stdout, "projection false", refusedLoad.stderr);
    assert.deepEqual(await readdir(junctionTarget), []);
    report.controls.refusedProjectionLoadsNothing = true;
    const { WindowsNativeProjectionError, projectWindowsNativeArtifact } =
      await import(
        pathToFileURL(
          join(packageRoot, "dist/windows/WindowsNativeProjection.js"),
        )
      );
    const heldHome = join(workspace, "projection-held-home");
    const heldEnvironment = {
      execFileSync: (file, args, options) =>
        execFileSync(file, [...args], options),
      homedir: () => heldHome,
      env: process.env,
      fs: nodeFs,
    };
    const heldArtifact = Buffer.from("rea-native-projection-refusal");
    const heldTarget = projectWindowsNativeArtifact(
      heldArtifact,
      heldEnvironment,
    );
    const readPrivateFixture = () =>
      native.call("cutter_bridge_read_descriptor", [
        dirname(heldTarget),
        basename(heldTarget),
        heldArtifact.length,
      ]);
    assert.deepEqual(readPrivateFixture(), heldArtifact);
    await commands.exec(
      "powershell.exe",
      windowsPowerShellArguments(
        windowsPowerShellObserverPrelude +
          String.raw`
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
        $image = [IO.FileInfo]$env:REA_TEST_PROJECTION_IMAGE
        foreach ($item in @($image, $image.Directory)) {
          $acl = $item.GetAccessControl('Owner,Access')
          if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
              !$user.Equals($acl.GetOwner([Security.Principal.SecurityIdentifier]))) {
            throw 'Expected an owned projection fixture'
          }
          $acl.SetAccessRuleProtection($true, $true)
          $acl.PurgeAccessRules($system)
          $item.SetAccessControl($acl)
          $rules = $item.GetAccessControl().GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
          if ($rules.Count -ne 1 -or !$user.Equals($rules[0].IdentityReference)) {
            throw 'Expected only the fixture owner to retain access'
          }
        }
      `,
      ),
      {
        timeout: windowsPowerShellObserverTimeoutMs,
        env: {
          ...windowsPowerShellEnvironment,
          REA_TEST_PROJECTION_IMAGE: heldTarget,
        },
      },
    );
    assert.throws(readPrivateFixture, /DACL/u);
    assert.equal(
      projectWindowsNativeArtifact(heldArtifact, heldEnvironment),
      heldTarget,
    );
    assert.deepEqual(readPrivateFixture(), heldArtifact);
    report.controls.cachedProjectionPermissionsRepaired = true;
    await writeFile(heldTarget, "stale");
    const heldReader = await startDeleteSharingDeniedReader(heldTarget);
    try {
      assert.throws(
        () => projectWindowsNativeArtifact(heldArtifact, heldEnvironment),
        WindowsNativeProjectionError,
      );
    } finally {
      await stopDeleteSharingDeniedReader(heldReader);
    }
    assert.deepEqual(await readdir(dirname(heldTarget)), [
      basename(heldTarget),
    ]);
    assert.equal(await readFile(heldTarget, "utf8"), "stale");
    report.controls.refusedProjectionRemovesItsTemporaryFile = true;
    const { supportedClients } = await import(
      pathToFileURL(join(packageRoot, "dist/application/SupportedClients.js"))
    );
    const { configureClientConfiguration } = await import(
      pathToFileURL(
        join(packageRoot, "dist/application/SetupClientConfiguration.js"),
      )
    );
    const configHome = join(workspace, "linked-config-home");
    const [client] = supportedClients(configHome, "win32", {}, {}, "cursor");
    assert(client);
    const targetConfig = join(configHome, "settings.json");
    const originalConfig = '{ "theme": "keep" }';
    const createLinkedConfig = `
      import { mkdir, symlink, writeFile } from "node:fs/promises";
      import { dirname } from "node:path";
      const [link, target, original] = process.argv.slice(1);
      await mkdir(dirname(link), { recursive: true });
      await writeFile(target, original);
      await symlink(target, link, "file");
    `;
    await commands.exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        createLinkedConfig,
        client.configPath,
        targetConfig,
        originalConfig,
      ],
      { timeout: 20_000 },
    );
    for (const [name, path] of [
      ["link", client.configPath],
      ["target", targetConfig],
    ])
      assert.deepEqual(
        native.call("config_path_owner_is_current_user", [path]),
        { owned: true },
        `The Windows setup fixture ${name} must belong to the current user.`,
      );
    const configured = await configureClientConfiguration(client, {}, [
      process.execPath,
      join(packageRoot, "scripts/rea.mjs"),
      "mcp",
    ]);
    assert.equal(configured.status, "configured", JSON.stringify(configured));
    assert((await lstat(client.configPath)).isSymbolicLink());
    const updatedConfig = JSON.parse(await readFile(targetConfig, "utf8"));
    assert.equal(updatedConfig.theme, "keep");
    assert(updatedConfig.mcpServers?.rea);
    assert.equal(
      await readFile(client.configPath + ".rea.backup", "utf8"),
      originalConfig,
    );
    report.controls.ownedClientConfigSymlink = true;
    const sourceDirectory = join(workspace, "source");
    await mkdir(sourceDirectory);
    const source = join(sourceDirectory, "target.bin");
    await writeFile(source, Buffer.alloc(1024 * 1024, 0x37));
    const observeVolumeSemantics = (path) =>
      process.argv[3] === undefined
        ? undefined
        : JSON.parse(
            execFileSync(
              resolve(process.argv[3]),
              ["volume-semantics", parse(path).root],
              { encoding: "utf8" },
            ),
          );
    const volumeSemantics = observeVolumeSemantics(workspace);
    if (volumeSemantics !== undefined) {
      assert.equal(volumeSemantics.persistentAcls, true);
      report.filesystem = volumeSemantics.filesystem;
    }
    const assertObservedFilesystem = (identity) => {
      if (volumeSemantics !== undefined)
        assert.equal(identity.filesystem, volumeSemantics.filesystem);
    };
    assertObservedFilesystem(native.inspection.filesystem);
    const sourceIdentity = native.call("open", [source]);
    assertObservedFilesystem(sourceIdentity);
    try {
      for (const requested of [
        source.replaceAll("\\", "/"),
        source.replace(/\\/u, "/"),
      ]) {
        const admitted = native.call("open", [requested]);
        try {
          assert.equal(admitted.requestedPath, requested);
          assert.equal(admitted.finalPath, sourceIdentity.finalPath);
          assert.equal(admitted.fileId, sourceIdentity.fileId);
          assert.equal(native.call("read", [admitted.handle, 0, 1])[0], 0x37);
        } finally {
          native.call("close", [admitted.handle]);
        }
      }
    } finally {
      native.call("close", [sourceIdentity.handle]);
    }
    for (const rejected of [
      source.replace(/^([A-Za-z]):\\/u, "$1:"),
      `${sourceDirectory}/../source/target.bin`,
      `${sourceDirectory}//target.bin`,
      `${source}:stream`,
      `\\\\?\\${source.replaceAll("\\", "/")}`,
      "//localhost/share/target.bin",
    ])
      assert.throws(() => native.call("open", [rejected]));
    assert.throws(
      () => native.call("cutter_bridge_verify_directory", [sourceDirectory]),
      /owner|DACL/u,
    );
    const threeTrusteesDirectory = join(workspace, "dacl-three-trustees");
    const unrelatedPrincipalDirectory = join(
      workspace,
      "dacl-unrelated-principal",
    );
    const inheritingDirectory = join(workspace, "dacl-inheriting");
    await mkdir(inheritingDirectory);
    await mkdir(threeTrusteesDirectory);
    await mkdir(unrelatedPrincipalDirectory);
    await commands.exec(
      "powershell.exe",
      windowsPowerShellArguments(
        windowsPowerShellObserverPrelude +
          String.raw`
        $sid = [Security.Principal.SecurityIdentifier]
        $u = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $sys = $sid::new('S-1-5-18')
        $auth = $sid::new('S-1-5-11')
        $rights = [Security.AccessControl.FileSystemRights]::FullControl
        $inh = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
        $prop = [Security.AccessControl.PropagationFlags]::None
        $allow = [Security.AccessControl.AccessControlType]::Allow
        function Set-ProtectedDirectoryTrustees([string]$target, [Security.Principal.SecurityIdentifier[]]$trustees) {
          $ds = [Security.AccessControl.DirectorySecurity]::new()
          $ds.SetOwner($u)
          $ds.SetAccessRuleProtection($true, $false)
          foreach ($t in $trustees) {
            $ds.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($t, $rights, $inh, $prop, $allow))
          }
          [IO.Directory]::SetAccessControl($target, $ds)
        }
        Set-ProtectedDirectoryTrustees $env:REA_TEST_DACL_THREE_PATH @($u, $sys, $auth)
        Set-ProtectedDirectoryTrustees $env:REA_TEST_DACL_UNRELATED_PATH @($u, $auth)
        Set-ProtectedDirectoryTrustees $env:REA_TEST_DACL_INHERITING_PATH @($u, $sys)
        $inheriting = [IO.Directory]::GetAccessControl($env:REA_TEST_DACL_INHERITING_PATH)
        $inheriting.SetAccessRuleProtection($false, $true)
        [IO.Directory]::SetAccessControl($env:REA_TEST_DACL_INHERITING_PATH, $inheriting)
        if ([IO.Directory]::GetAccessControl($env:REA_TEST_DACL_INHERITING_PATH).AreAccessRulesProtected) {
          throw 'The inheritance test directory must have an unprotected DACL'
        }
      `,
      ),
      {
        timeout: windowsPowerShellObserverTimeoutMs,
        env: {
          ...windowsPowerShellEnvironment,
          REA_TEST_DACL_INHERITING_PATH: inheritingDirectory,
          REA_TEST_DACL_THREE_PATH: threeTrusteesDirectory,
          REA_TEST_DACL_UNRELATED_PATH: unrelatedPrincipalDirectory,
        },
      },
    );
    assert.throws(
      () =>
        native.call("cutter_bridge_verify_directory", [threeTrusteesDirectory]),
      (failure) => {
        assert.equal(failure.code, "EACCES");
        assert.equal(failure.win32Code, 5);
        assert.equal(
          failure.constraint,
          "Private DACL contains unexpected trustees; ace_count=3 protected=1 token_user_equals_system=0",
        );
        return true;
      },
    );
    assert.throws(
      () =>
        native.call("cutter_bridge_verify_directory", [
          unrelatedPrincipalDirectory,
        ]),
      (failure) => {
        assert.equal(failure.code, "EACCES");
        assert.equal(failure.win32Code, 5);
        assert.equal(
          failure.constraint,
          "Private DACL permits an unrelated principal; ace_count=2 protected=1 token_user_equals_system=0",
        );
        return true;
      },
    );
    assert.throws(
      () =>
        native.call("cutter_bridge_verify_directory", [inheritingDirectory]),
      (failure) => {
        assert.equal(failure.win32Code, 5);
        assert.match(
          failure.constraint,
          /^Private root DACL allows inheritance; ace_count=\d+ protected=0 /u,
        );
        return true;
      },
    );
    report.controls.ordinaryDriveSeparatorsAndRequestedIdentity = true;
    const sharingParent = WindowsPrivateRuntime.create(
      workspace,
      "rea-sharing-parent-",
    );
    try {
      await assert.rejects(
        PrivateRuntimeRoot.create({ parent: sharingParent.observation.path }),
        (failure) => {
          assert.ok(failure instanceof PrivateRuntimeRootUnavailableError);
          assert.equal(failure.retryable, true);
          assert.ok(failure.cause instanceof Error);
          assert.equal(failure.cause.win32Code, 32);
          assert.equal(failure.cause.runtimeAllocation, "not-started");
          return true;
        },
      );
      assert.deepEqual(await readdir(sharingParent.observation.path), []);
      report.controls.transientRuntimeAdmissionBeforeAllocation = true;
    } finally {
      await sharingParent.close();
    }
    const driveRoot = parse(workspace).root;
    const runtimeParent = ghidraSessionRoot({
      base: join(driveRoot, ".Tmp", "scratch"),
    });
    assert.equal(runtimeParent, driveRoot);
    const driveRootRuntime = native.call("runtime_create", [
      runtimeParent,
      "rea-drive-root-",
    ]);
    assertObservedFilesystem(driveRootRuntime);
    try {
      assert.equal(driveRootRuntime.path.startsWith(`${driveRoot}\\`), false);
      assert.equal(dirname(driveRootRuntime.path), driveRoot);
      const snapshot = await native.call("runtime_snapshot", [
        driveRootRuntime.handle,
        source,
        "probe.bin",
      ]);
      const sourceBytes = await readFile(source);
      assert.equal(
        snapshot.sha256,
        createHash("sha256").update(sourceBytes).digest("hex"),
      );
      assert.equal(snapshot.source.requestedPath, source);
      assertObservedFilesystem(snapshot.source);
      assertObservedFilesystem(snapshot.snapshot);
      const readback = native.call("runtime_open", [
        driveRootRuntime.handle,
        "probe.bin",
      ]);
      assertObservedFilesystem(readback);
      try {
        assert.equal(readback.size, sourceBytes.byteLength);
        assert.deepEqual(
          native.call("read", [readback.handle, 0, 65536]),
          sourceBytes.subarray(0, 65536),
        );
      } finally {
        native.call("close", [readback.handle]);
      }
      if (process.env.REA_TEST_CROSS_VOLUME_SOURCE !== undefined) {
        const crossVolume = observeVolumeSemantics(
          process.env.REA_TEST_CROSS_VOLUME_SOURCE,
        );
        assert.ok(crossVolume !== undefined && volumeSemantics !== undefined);
        assert.notEqual(crossVolume.filesystem, volumeSemantics.filesystem);
        const crossSnapshot = await native.call("runtime_snapshot", [
          driveRootRuntime.handle,
          process.env.REA_TEST_CROSS_VOLUME_SOURCE,
          "cross-volume.bin",
        ]);
        assert.equal(crossSnapshot.source.filesystem, crossVolume.filesystem);
        assert.equal(
          crossSnapshot.snapshot.filesystem,
          volumeSemantics.filesystem,
        );
        report.controls.crossVolumeSnapshotIdentity = true;
      }
    } finally {
      native.call("runtime_close", [driveRootRuntime.handle]);
    }
    assert.equal(await exists(driveRootRuntime.path), false);
    report.controls.driveRootRuntimeParent = true;
    const snapshotOwner = WindowsPrivateRuntime.create(
      workspace.replace(/\\/u, "/"),
      "single-flight-",
    );
    assertObservedFilesystem(snapshotOwner.observation);
    try {
      const rejectedController = new AbortController();
      const requestedSource = source.replaceAll("\\", "/");
      const accepted = snapshotOwner.snapshot(requestedSource, "accepted.bin");
      const rejected = snapshotOwner.snapshot(
        source,
        "rejected.bin",
        rejectedController.signal,
      );
      rejectedController.abort();
      await assert.rejects(rejected, /Runtime snapshot is still pending/u);
      const completed = await accepted;
      assert.equal(completed.source.requestedPath, requestedSource);
      assert.equal(completed.sha256, await sha256File(source));
      assert.equal(
        await exists(join(snapshotOwner.observation.path, "rejected.bin")),
        false,
      );
      report.controls.singleFlightCancellationOwnership = true;
    } finally {
      await snapshotOwner.close();
    }
    const unrelatedFile = join(workspace, "unrelated-file");
    await writeFile(unrelatedFile, "preserve unrelated writes");
    if (process.argv[3] !== undefined) {
      await verifyVolumeRootAppendLease({
        fixturePath: process.argv[3],
        volumeRoot: parse(source).root,
        verifyAdmission: () => {
          const rootGuard = native.call("open", [source]);
          native.call("close", [rootGuard.handle]);
        },
      });
      report.controls.volumeRootAdmissionWithAppendHandle = true;
    }
    const admitted = native.call("open", [source]);
    try {
      await assert.rejects(
        rename(sourceDirectory, `${sourceDirectory}-replacement`),
      );
      await assert.rejects(open(source, "r+"));
      await rename(unrelatedFile, `${unrelatedFile}-renamed`);
      if (process.argv[3] !== undefined) {
        const observation = JSON.parse(
          execFileSync(
            resolve(process.argv[3]),
            ["reparse-directory", sourceDirectory, workspace],
            { encoding: "utf8" },
          ),
        );
        assert.equal(
          observation.reparseConversionDenied,
          true,
          "An admitted ancestor was converted into a junction.",
        );
        report.controls.inPlaceAncestorReparseDenied = true;
      }
      assert.throws(() => native.call("read", [{}, 0, 1]));
      assert.throws(() => native.call("read", [admitted.handle, NaN, 1]));
      assert.equal(native.call("read", [admitted.handle, 0, 1])[0], 0x37);
    } finally {
      native.call("close", [admitted.handle]);
    }
    assert.throws(() => native.call("read", [admitted.handle, 0, 1]));
    const junction = join(workspace, "junction");
    await symlink(sourceDirectory, junction, "junction");
    assert.throws(
      () => native.call("open", [join(junction, "target.bin")]),
      /Reparse/u,
    );
    assert.throws(
      () => native.call("cutter_bridge_verify_directory", [junction]),
      /Reparse/u,
    );
    assert.throws(() => native.call("open", [source + ":stream"]));
    const runtime = native.call("runtime_create", [
      workspace.replaceAll("\\", "/"),
      "private root with spaces-",
    ]);
    const sentinel = join(sourceDirectory, "sentinel");
    await writeFile(sentinel, "preserve");
    const runtimeVerificationErrors = [];
    try {
      const acl = JSON.parse(
        observeWithWindowsPowerShell(privateRuntimeAclObserver, {
          REA_TEST_PRIVATE_RUNTIME_PATH: runtime.path,
        }),
      );
      assert.deepEqual(acl, {
        protected: true,
        ownerMatchesUser: true,
        trusteesOnlyUserAndSystem: true,
        count: 2,
        rootReadonly: true,
      });
      native.call("runtime_mkdir", [runtime.handle, "inputs"]);
      native.call("runtime_write", [
        runtime.handle,
        "descriptor.json",
        Buffer.from("fixture"),
      ]);
      const bridgeVerification = native.call("cutter_bridge_verify_directory", [
        runtime.path,
      ]);
      assert.equal(bridgeVerification.privateDacl, true);
      assertObservedFilesystem(bridgeVerification.identity);
      if (volumeSemantics !== undefined)
        report.controls.observedFilesystemIdentity = true;
      assert.equal(
        native
          .call("cutter_bridge_read_descriptor", [
            runtime.path,
            "descriptor.json",
            64 * 1024,
          ])
          .toString("utf8"),
        "fixture",
      );
      const descriptorJunction = join(runtime.path, "descriptor-link.json");
      await symlink(sourceDirectory, descriptorJunction, "junction");
      assert.throws(() =>
        native.call("cutter_bridge_read_descriptor", [
          runtime.path,
          "descriptor-link.json",
          64 * 1024,
        ]),
      );
      assert.throws(
        () =>
          native.call("cutter_bridge_read_descriptor", [
            runtime.path,
            "descriptor.json",
            3,
          ]),
        /byte limit/u,
      );
      assert.throws(
        () =>
          native.call("cutter_bridge_read_descriptor", [
            runtime.path,
            "..\\escape.json",
            64 * 1024,
          ]),
        /filename component/u,
      );
      assert.throws(() =>
        native.call("runtime_write", [
          runtime.handle,
          "descriptor.json",
          Buffer.from("replace"),
        ]),
      );
      assert.throws(() =>
        native.call("runtime_mkdir", [runtime.handle, "..\\escape"]),
      );
      const pending = native.call("runtime_snapshot", [
        runtime.handle,
        source,
        "inputs\\target.bin",
      ]);
      assert.ok(pending instanceof Promise);
      assert.throws(
        () => native.call("runtime_close", [runtime.handle]),
        /pending/u,
      );
      const snapshot = await pending;
      assert.equal(snapshot.sha256, await sha256File(source));
      assert.equal(snapshot.source.requestedPath, source);
      await assert.rejects(
        writeFile(join(runtime.path, "inputs", "target.bin"), "replace"),
      );
      await symlink(
        sourceDirectory,
        join(runtime.path, "outside-junction"),
        "junction",
      );
      const cancelled = native.call("runtime_snapshot", [
        runtime.handle,
        source,
        "cancelled.bin",
      ]);
      native.call("runtime_snapshot_cancel", [runtime.handle]);
      await assert.rejects(cancelled, /cancelled/u);
      assert.equal(await exists(join(runtime.path, "cancelled.bin")), false);
      const readbackRuntime = WindowsPrivateRuntime.create(
        workspace.replaceAll("\\", "/"),
        "readback-",
      );
      try {
        const written = "runtime-write-readback";
        const sourceBytes = await readFile(source);
        readbackRuntime.writeFile("written.txt", written);
        assert.equal(
          readbackRuntime.readFile("written.txt", Buffer.byteLength(written)),
          written,
        );
        const readbackSnapshot = await readbackRuntime.snapshot(
          source,
          "snapshot.bin",
        );
        assert.equal(
          readbackSnapshot.sha256,
          createHash("sha256").update(sourceBytes).digest("hex"),
        );
        assert.equal(
          readbackRuntime.readFile("snapshot.bin", sourceBytes.byteLength),
          sourceBytes.toString("utf8"),
        );
        const writtenPath = join(
          readbackRuntime.observation.path,
          "written.txt",
        );
        await assert.rejects(writeFile(writtenPath, "replace"));
        await assert.rejects(rename(writtenPath, `${writtenPath}.renamed`));
        await assert.rejects(rm(writtenPath));
        assert.equal(
          readbackRuntime.readFile("written.txt", Buffer.byteLength(written)),
          written,
        );
        const snapshotPath = join(
          readbackRuntime.observation.path,
          "snapshot.bin",
        );
        const readerDigest = observeWithWindowsPowerShell(
          String.raw`
          $stream = [IO.File]::Open($env:REA_SNAPSHOT_READER_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
          $hash = [Security.Cryptography.SHA256]::Create()
          try { [Console]::Out.Write([BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()) }
          finally { $hash.Dispose(); $stream.Dispose() }
        `,
          { REA_SNAPSHOT_READER_PATH: snapshotPath },
        );
        assert.equal(readerDigest, readbackSnapshot.sha256);
        await assert.rejects(writeFile(snapshotPath, "replace"));
        await assert.rejects(rename(snapshotPath, `${snapshotPath}.renamed`));
        await assert.rejects(rm(snapshotPath));
        assert.equal(
          readbackRuntime.readFile("snapshot.bin", sourceBytes.byteLength),
          sourceBytes.toString("utf8"),
        );
        report.controls = {
          ...report.controls,
          completedRuntimeFileReadback: true,
          completedRuntimeFileMutationDenied: true,
          snapshotReadWriteSharingReader: true,
        };
      } finally {
        await readbackRuntime.close();
      }
      const retryRuntime = WindowsPrivateRuntime.create(
        workspace,
        "cleanup-retry-",
      );
      const heldPath = join(retryRuntime.observation.path, "snapshot.bin");
      let holder;
      await withVerifierCleanup(async () => {
        await retryRuntime.snapshot(source, "snapshot.bin");
        holder = await startDeleteSharingDeniedReader(heldPath);
        await assert.rejects(retryRuntime.close(), { win32Code: 32 });
        assert.equal(
          windowsPrivateRuntime(retryRuntime.observation.path),
          retryRuntime,
        );
        assert.equal(await exists(heldPath), true);
        assert.throws(
          () => retryRuntime.writeFile("after-close.txt", "forbidden"),
          /Windows private runtime cleanup is in progress or complete/u,
        );
        assert.equal(
          await exists(join(retryRuntime.observation.path, "after-close.txt")),
          false,
        );
        holder.child.stdin.end("\n");
        const [exitCode] = await holder.closed;
        assert.equal(exitCode, 0);
        await retryRuntime.close();
        await retryRuntime.close();
        assert.equal(await exists(retryRuntime.observation.path), false);
        assert.throws(
          () => windowsPrivateRuntime(retryRuntime.observation.path),
          /No native private runtime/u,
        );
        report.controls.cleanupFailureRetainsOwnershipForRetry = true;
      }, [
        async () => {
          if (holder !== undefined) await stopDeleteSharingDeniedReader(holder);
        },
        () => retryRuntime.close(),
      ]);
      const transientRuntime = WindowsPrivateRuntime.create(
        workspace,
        "cleanup-transient-",
      );
      const transientHeldPath = join(
        transientRuntime.observation.path,
        "snapshot.bin",
      );
      let transientHolder;
      await withVerifierCleanup(async () => {
        await transientRuntime.snapshot(source, "snapshot.bin");
        transientHolder =
          await startDeleteSharingDeniedReader(transientHeldPath);
        let closeSettled = false;
        const closing = transientRuntime.close();
        void closing.then(
          () => {
            closeSettled = true;
          },
          () => {
            closeSettled = true;
          },
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(closeSettled, false);
        transientHolder.child.stdin.end("\n");
        const [, [exitCode]] = await Promise.all([
          closing,
          transientHolder.closed,
        ]);
        assert.equal(exitCode, 0);
        assert.equal(await exists(transientRuntime.observation.path), false);
        assert.throws(
          () => windowsPrivateRuntime(transientRuntime.observation.path),
          /No native private runtime/u,
        );
        report.controls.cleanupTransientConflictRetries = true;
      }, [
        async () => {
          if (transientHolder !== undefined)
            await stopDeleteSharingDeniedReader(transientHolder);
        },
        () => transientRuntime.close(),
      ]);
      report.controls = {
        ...report.controls,
        protectedDaclReadback: true,
        sourceReplacementDenied: true,
        sourceWriteDenied: true,
        unrelatedFilesystemRenamePreserved: true,
        junctionAdmissionDenied: true,
        alternateStreamsDenied: true,
        forgedAndClosedHandlesDenied: true,
        immutableSnapshotDigest: true,
        asynchronousSnapshot: true,
        snapshotCancellation: true,
      };
      const readonlyChildren = JSON.parse(
        observeWithWindowsPowerShell(
          String.raw`
          $observations = foreach ($item in $env:REA_TEST_READONLY_CHILDREN.Split([char]10)) {
            $current = [int][IO.File]::GetAttributes($item)
            $next = if (($current -band 16) -ne 0) { $current -bor 1 } else { 1 }
            [IO.File]::SetAttributes($item, [IO.FileAttributes]$next)
            $a = [int][IO.File]::GetAttributes($item)
            '{"readonly":' + (Format-JsonBoolean (($a -band 1) -ne 0)) +
              ',"directory":' + (Format-JsonBoolean (($a -band 16) -ne 0)) +
              ',"onlyReadonly":' + (Format-JsonBoolean ($a -eq 1)) + '}'
          }
          [Console]::Out.Write('[' + ($observations -join ',') + ']')
        `,
          {
            REA_TEST_READONLY_CHILDREN: [
              join(runtime.path, "inputs"),
              join(runtime.path, "inputs", "target.bin"),
            ].join("\n"),
          },
        ),
      );
      assert.deepEqual(readonlyChildren, [
        { readonly: true, directory: true, onlyReadonly: false },
        { readonly: true, directory: false, onlyReadonly: true },
      ]);
    } catch (failure) {
      runtimeVerificationErrors.push(failure);
    }
    try {
      native.call("runtime_close", [runtime.handle]);
    } catch (cleanupFailure) {
      runtimeVerificationErrors.push(cleanupFailure);
    }
    if (runtimeVerificationErrors.length === 1)
      throw runtimeVerificationErrors[0];
    if (runtimeVerificationErrors.length > 1)
      throw new AggregateError(
        runtimeVerificationErrors,
        "Native runtime verification and cleanup failed",
      );
    assert.equal(await exists(runtime.path), false);
    assert.equal(await readFile(sentinel, "utf8"), "preserve");
    report.controls.cleanupDoesNotTraverseJunctions = true;
    report.controls.readonlyRootAndChildrenRemoved = true;
    report.controls.readonlyFileWithoutArchiveAttributeRemoved = true;
    const treeFixturePath = join(workspace, "tree.mjs");
    await writeFile(
      treeFixturePath,
      `import {spawn} from 'node:child_process'; import {writeFileSync} from 'node:fs';
const depth=Number(process.argv[2]); writeFileSync(process.argv[3]+depth,String(process.pid));
if(depth>0)spawn(process.execPath,[import.meta.filename,String(depth-1),process.argv[3]],{detached:true,stdio:'ignore'});
setInterval(()=>{},1000);\n`,
    );
    const pidPrefix = join(workspace, "pid-");
    const child = launch([
      "--max-old-space-size=128",
      treeFixturePath,
      "2",
      pidPrefix,
    ]);
    const unrelated = spawn(
      process.execPath,
      ["--max-old-space-size=128", "-e", "setInterval(()=>{},1000)"],
      { stdio: "ignore" },
    );
    try {
      for (
        let attempt = 0;
        attempt < 200 && !(await exists(pidPrefix + "0"));
        attempt++
      )
        await delay();
      const pids = await Promise.all(
        [0, 1, 2].map(async (depth) =>
          Number(await readFile(pidPrefix + depth, "utf8")),
        ),
      );
      assert.ok(
        native.call("process_poll", [child.handle]).activeProcesses >= 3,
      );
      native.call("process_terminate", [child.handle]);
      assert.equal((await wait(child)).activeProcesses, 0);
      assert.equal(pids.some(live), false);
      assert.ok(unrelated.pid !== undefined && live(unrelated.pid));
      report.processes.descendantsAndDetachedDescendantsTerminated = true;
      report.processes.unrelatedProcessPreserved = true;
    } finally {
      native.call("process_terminate", [child.handle]);
      await wait(child);
      native.call("process_close", [child.handle]);
      if (unrelated.exitCode === null) {
        const closed = new Promise((resolve) =>
          unrelated.once("close", resolve),
        );
        unrelated.kill();
        await closed;
      }
    }
    const ownerClose = launch([
      "--max-old-space-size=128",
      treeFixturePath,
      "0",
      join(workspace, "owner-close-"),
    ]);
    native.call("process_close", [ownerClose.handle]);
    for (let attempt = 0; attempt < 100 && live(ownerClose.pid); attempt++)
      await delay();
    assert.equal(live(ownerClose.pid), false);
    report.processes.killOnOwnerClose = true;
    report.processes.protocolInput = await verifyWindowsProtocolInput(
      packageRoot,
      workspace,
    );
    report.processes.jobMemoryLimit = await verifyWindowsJobMemoryLimit(
      packageRoot,
      workspace,
    );
    const exited = launch([
      "--max-old-space-size=128",
      "-e",
      "console.log('observed');process.exit(7)",
    ]);
    const settled = await wait(exited);
    assert.equal(settled.exitCode, 7);
    assert.match(settled.output, /observed/u);
    native.call("process_close", [exited.handle]);
    report.processes.normalExitAndOutput = true;
    const forwardCommand = process.execPath.replaceAll("\\", "/");
    const forwardProcess = native.call("process_spawn", [
      forwardCommand,
      [forwardCommand, "-e", "console.log('forward executable')"]
        .map(quote)
        .join(" "),
      workspace,
      environment,
    ]);
    try {
      const completed = await wait(forwardProcess);
      assert.equal(completed.exitCode, 0);
      assert.match(completed.output, /forward executable/u);
      report.processes.ordinaryDriveSeparators = true;
    } finally {
      native.call("process_close", [forwardProcess.handle]);
    }
    const boundaryFixture = process.argv[3];
    if (boundaryFixture !== undefined) {
      const before = JSON.parse(
        execFileSync(boundaryFixture, [], { encoding: "utf8" }),
      );
      const boundary = native.call("process_spawn", [
        boundaryFixture,
        `${quote(boundaryFixture)} breakaway`,
        workspace,
        environment,
      ]);
      const denied = await wait(boundary);
      native.call("process_close", [boundary.handle]);
      assert.equal(JSON.parse(denied.output).breakawayDenied, true);
      const tokenChild = native.call("process_spawn", [
        boundaryFixture,
        quote(boundaryFixture),
        workspace,
        environment,
      ]);
      const observed = await wait(tokenChild);
      native.call("process_close", [tokenChild.handle]);
      assert.equal(JSON.parse(observed.output).defaultOwnerIsUser, true);
      const after = JSON.parse(
        execFileSync(boundaryFixture, [], { encoding: "utf8" }),
      );
      assert.deepEqual(after, before);
      report.processes.breakawayDenied = true;
      report.processes.childOwnerNormalizedWithoutChangingCaller = true;
      report.callerToken = before;
      const environmentChild = native.call("process_spawn", [
        boundaryFixture,
        `${quote(boundaryFixture)} environment`,
        workspace,
        [
          "z_REA=z",
          "_REA=underscore",
          "A_REA=a",
          "REA_CASE=first",
          "rea_case=last",
          "REA_ß=sharp",
          "REA_SS=double",
        ],
      ]);
      const childEnvironment = await wait(environmentChild);
      native.call("process_close", [environmentChild.handle]);
      assert.deepEqual(JSON.parse(childEnvironment.output), {
        ordinallySorted: true,
        lastDuplicateSelected: true,
        unicodeNamesPreserved: true,
      });
      report.processes.windowsEnvironmentSemantics = true;
      const callerAffinity = JSON.parse(
        execFileSync(boundaryFixture, ["affinity", String(process.pid)], {
          encoding: "utf8",
        }),
      );
      const affinityChild = native.call("process_spawn", [
        boundaryFixture,
        `${quote(boundaryFixture)} affinity`,
        workspace,
        environment,
      ]);
      const observedAffinity = await wait(affinityChild);
      native.call("process_close", [affinityChild.handle]);
      assert.equal(observedAffinity.exitCode, 0);
      const childAffinity = JSON.parse(observedAffinity.output);
      const sharedGroup =
        callerAffinity.singleProcessorGroup &&
        childAffinity.singleProcessorGroup &&
        callerAffinity.processorGroup === childAffinity.processorGroup;
      if (sharedGroup)
        assert.equal(childAffinity.affinityMask, callerAffinity.affinityMask);
      else assert.equal(callerAffinity.affinityMask, callerAffinity.systemMask);
      report.processes.callerAffinityBoundsOwnedProcessOrRefusesToWiden = true;
      report.callerAffinity = {
        ...callerAffinity,
        sharedGroupWithChild: sharedGroup,
      };
    }
    const ownerFixture = join(workspace, "owner.mjs");
    const ownerPidFile = join(workspace, "crash-child.pid");
    const moduleUrl = pathToFileURL(
      join(packageRoot, "dist/windows/WindowsNativeLoader.js"),
    ).href;
    await writeFile(
      ownerFixture,
      `import {writeFileSync} from 'node:fs';
import {requireWindowsNativeAuthority} from ${JSON.stringify(moduleUrl)};
const native=requireWindowsNativeAuthority();
const env=Object.entries(process.env).map(([k,v])=>k+'='+v);
const child=native.call('process_spawn',[process.execPath,${JSON.stringify([process.execPath, "--max-old-space-size=128", treeFixturePath, "0", join(workspace, "crash-descendant-")].map(quote).join(" "))},${JSON.stringify(workspace)},env]);
writeFileSync(${JSON.stringify(ownerPidFile)},String(child.pid));setInterval(()=>{},1000);\n`,
    );
    const owner = spawn(
      process.execPath,
      ["--max-old-space-size=128", ownerFixture],
      { stdio: "ignore" },
    );
    try {
      for (
        let attempt = 0;
        attempt < 200 && !(await exists(ownerPidFile));
        attempt++
      )
        await delay();
      const pid = Number(await readFile(ownerPidFile, "utf8"));
      const closed = new Promise((resolve) => owner.once("close", resolve));
      owner.kill("SIGKILL");
      await closed;
      for (let attempt = 0; attempt < 100 && live(pid); attempt++)
        await delay();
      assert.equal(live(pid), false);
      report.processes.ownerForcedExitKillsOwnedChild = true;
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) {
        const closed = new Promise((resolve) => owner.once("close", resolve));
        owner.kill("SIGKILL");
        await closed;
      }
    }
  } catch (cause) {
    console.error(
      "Native conformance failed",
      cause.code ?? cause.name,
      cause.constraint ?? "assertion",
    );
    throw cause;
  }
});
report.ok = true;
if (process.argv[4] !== undefined)
  await writeFile(process.argv[4], `${JSON.stringify(report)}\n`);
process.stdout.write(`${JSON.stringify(report)}\n`);

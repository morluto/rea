import { statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, it } from "vitest";

import {
  executePortableBatchHelp,
  executePortableCommand,
} from "../../scripts/lib/portable-command.mjs";
import { prepareLauncherProbe } from "../fixtures/portableLauncher.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createVerifierCommands } from "../../scripts/lib/verify-commands.mjs";
import {
  createWindowsOwnedCommand,
  loadWindowsOwnedProcessClass,
  superviseWindowsOwnedProcess,
} from "../../scripts/lib/windows-owned-command.mjs";
import { waitFor } from "../support/testWait.js";

type PowerShell7Resolution =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "skip" }
  | { readonly kind: "missing-in-ci" };

const environmentValue = (
  environment: Readonly<NodeJS.ProcessEnv>,
  name: string,
): string | undefined => {
  const key = Object.keys(environment).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : environment[key];
};

const expandWindowsEnvironment = (
  value: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): string =>
  value.replace(
    /%([^%]+)%/gu,
    (match, name: string) => environmentValue(environment, name) ?? match,
  );

const resolvePowerShell7 = (
  environment: Readonly<NodeJS.ProcessEnv>,
  inspect: (path: string) => boolean = (path) => statSync(path).isFile(),
): PowerShell7Resolution => {
  const localAppData = environmentValue(environment, "LOCALAPPDATA");
  const storeAliasDirectory =
    localAppData === undefined
      ? undefined
      : win32
          .join(localAppData, "Microsoft", "WindowsApps")
          .replaceAll("/", "\\")
          .toLowerCase();
  const candidates: string[] = [];
  const pathValue = environmentValue(environment, "PATH") ?? "";
  for (const entry of pathValue.split(";")) {
    const directory = expandWindowsEnvironment(
      entry.trim().replace(/^"(.*)"$/u, "$1"),
      environment,
    );
    if (directory !== "") candidates.push(win32.join(directory, "pwsh.exe"));
  }
  for (const name of ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]) {
    const directory = environmentValue(environment, name);
    if (directory !== undefined && directory !== "")
      candidates.push(win32.join(directory, "PowerShell", "7", "pwsh.exe"));
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = candidate.replaceAll("/", "\\").toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (
      storeAliasDirectory !== undefined &&
      win32.dirname(normalized) === storeAliasDirectory
    )
      continue;
    try {
      if (inspect(candidate)) return { kind: "found", path: candidate };
    } catch {
      continue;
    }
  }
  return ["", "0", "false"].includes(
    (environmentValue(environment, "CI") ?? "").toLowerCase(),
  )
    ? { kind: "skip" }
    : { kind: "missing-in-ci" };
};

const powerShell7 =
  process.platform === "win32"
    ? resolvePowerShell7(process.env)
    : ({ kind: "skip" } as const);

const requirePowerShell7 = (
  context: { skip: () => void },
  resolution: PowerShell7Resolution = powerShell7,
): string => {
  if (resolution.kind === "found") return resolution.path;
  if (resolution.kind === "missing-in-ci")
    throw new Error(
      "PowerShell 7 (pwsh.exe) is required in CI, but no non-Store installation was found on PATH or in the standard install locations",
    );
  context.skip();
  throw new Error("PowerShell 7 test skipped");
};

it.skipIf(process.platform !== "win32")(
  "finds batch help outside the package cwd and preserves literal path markers",
  async () => {
    const cwd = await createTestTempDirectory("rea-portable-batch-");
    const directory = join(cwd, "package %REA_PORTABLE_PROBE% & !NAME! 中文");
    await mkdir(directory);
    await writeFile(
      join(directory, "rea.cmd"),
      "@echo off\r\necho portable-batch-ok\r\ncd\r\n",
      "utf8",
    );
    const commands = await createVerifierCommands();
    try {
      const result = await executePortableBatchHelp(commands, directory, {
        cwd,
        env: {
          ...process.env,
          REA_PORTABLE_PROBE: "expanded",
          NAME: "expanded",
        },
        timeout: 5_000,
        maxBuffer: 4096,
      });
      expect(result.stdout.trim().split("\r\n")).toEqual([
        "portable-batch-ok",
        cwd,
      ]);
      expect(result.stderr).toBe("");
    } finally {
      await commands.close();
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "preserves command output and nonzero status and rejects output overflow",
  async () => {
    const commands = await createVerifierCommands();
    const options = {
      cwd: await createTestTempDirectory("rea-portable-output-"),
      env: process.env,
      timeout: 5_000,
      maxBuffer: 4096,
    };
    const source =
      'process.stdout.write("中文");process.stderr.write("diagnostic");';
    await expect(
      executePortableCommand(
        commands,
        process.execPath,
        ["-e", source],
        options,
      ),
    ).resolves.toEqual({ stdout: "中文", stderr: "diagnostic" });
    await expect(
      executePortableCommand(
        commands,
        process.execPath,
        ["-e", `${source}process.exitCode=17;`],
        options,
      ),
    ).rejects.toMatchObject({ code: 17, stdout: "中文", stderr: "diagnostic" });
    await expect(
      executePortableCommand(
        commands,
        process.execPath,
        [
          "-e",
          'setInterval(() => process.stdout.write("x".repeat(8192)), 10);',
        ],
        options,
      ),
    ).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    await commands.close();
  },
);

it
  .skipIf(process.platform !== "win32")
  .concurrent.for(["powershell", "batch", "session"])(
  "%s portable timeout settles only after the launcher's descendant stops writing",
  async (mode, { onTestFinished }) => {
    const root = await createTestTempDirectory("rea-portable-timeout-", {
      registerCleanup: onTestFinished,
    });
    const activity = join(root, "activity");
    const stop = join(root, "stop");
    await writeFile(
      join(root, "rea.cmd"),
      '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0runtime\\launch.mjs"\r\nexit /b %errorlevel%\r\n',
      "utf8",
    );
    const session = join(root, "session.ps1");
    await writeFile(
      session,
      "param([string]$Launcher)\n& $Launcher\nexit $LASTEXITCODE\n",
      "utf8",
    );
    await prepareLauncherProbe(
      root,
      `import { appendFileSync, existsSync } from 'node:fs';
       setInterval(() => {
         if (existsSync(${JSON.stringify(stop)})) process.exit(0);
         appendFileSync(${JSON.stringify(activity)}, 'active\\n');
       }, 20);`,
    );
    const powershell = join(
      process.env.SystemRoot!,
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    const arguments_ = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
    ];
    const command =
      mode === "batch"
        ? join(process.env.SystemRoot!, "System32/cmd.exe")
        : powershell;
    const args =
      mode === "batch"
        ? ["/d", "/v:on", "/s", "/c", '""rea.cmd""']
        : mode === "session"
          ? [...arguments_, session, join(root, "rea.ps1")]
          : [...arguments_, join(root, "rea.ps1")];
    const commands = await createVerifierCommands();
    try {
      await expect(
        executePortableCommand(commands, command, args, {
          cwd: root,
          env: process.env,
          timeout: 30_000,
          maxBuffer: 4096,
          windowsVerbatimArguments: mode === "batch",
        }),
      ).rejects.toMatchObject({ code: "ETIMEDOUT" });
      const atCompletion = await readFile(activity, "utf8");
      expect(atCompletion.length).toBeGreaterThan(0);
      await delay(200);
      expect(await readFile(activity, "utf8")).toBe(atCompletion);
    } finally {
      await writeFile(stop, "stop", "utf8");
      await delay(200);
      await commands.close();
    }
  },
);

it.skipIf(process.platform !== "win32").for([
  { shell: "node", mode: "mcp" },
  { shell: "powershell.exe", mode: "mcp" },
  { shell: "powershell.exe", mode: "--mcp" },
  { shell: "powershell.exe", mode: "-" },
  { shell: "powershell-utf8", mode: "mcp" },
  { shell: "powershell-utf8", mode: "-" },
  { shell: "pwsh.exe", mode: "mcp" },
  { shell: "pwsh.exe", mode: "--mcp" },
  { shell: "pwsh.exe", mode: "-" },
] as const)(
  "$shell relays full-duplex $mode bytes before stdin EOF and preserves the exit code",
  async ({ shell, mode }, context) => {
    const powerShell7Path =
      shell === "pwsh.exe" ? requirePowerShell7(context) : undefined;
    const firstLine = `${shell === "powershell-utf8" ? "\uFEFF" : ""}first-中文\n`;
    const root = await createTestTempDirectory("rea-portable-duplex-");
    await prepareLauncherProbe(
      root,
      `
      import { createInterface } from "node:readline";
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      process.stderr.write("fixture-ready\\n");
      input.on("line", (line) => {
        process.stderr.write("e".repeat(256 * 1024));
        process.stdout.write(line + "\\n");
      });
      input.on("close", () => {
        process.stdout.write("eof\\n");
        process.exitCode = 17;
      });
    `,
    );
    const child = createWindowsOwnedCommand({
      WindowsOwnedProcess: await loadWindowsOwnedProcessClass(),
      command:
        shell === "node"
          ? join(root, "runtime/node.exe")
          : shell.startsWith("powershell")
            ? join(
                process.env.SystemRoot!,
                "System32/WindowsPowerShell/v1.0/powershell.exe",
              )
            : (powerShell7Path ?? shell),
      arguments:
        shell === "node"
          ? [join(root, "runtime/launch.mjs"), mode]
          : [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              ...(shell === "powershell-utf8" ||
              (shell === "powershell.exe" && mode === "-")
                ? [
                    "-Command",
                    `${shell === "powershell-utf8" ? "[Console]::InputEncoding = [Text.UTF8Encoding]::new($true); " : ""}& '${join(root, "rea.ps1").replaceAll("'", "''")}' '${mode}'; exit $LASTEXITCODE`,
                  ]
                : ["-File", join(root, "rea.ps1"), mode]),
            ],
      cwd: root,
      environment: process.env,
      stdin: "pipe",
    });
    const lifecycle = superviseWindowsOwnedProcess(child);
    let completion: unknown = "running";
    void lifecycle.finished.then(
      (result) => {
        completion = result;
      },
      (cause: unknown) => {
        completion = String(cause);
      },
    );
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (bytes: Buffer) => {
      output.push(Buffer.from(bytes));
    });
    child.stderr.on("data", (bytes: Buffer) => {
      errors.push(Buffer.from(bytes));
    });
    const stdout = () => Buffer.concat(output).toString("utf8");
    const stderr = () => Buffer.concat(errors);
    const diagnostic = () =>
      JSON.stringify({
        completion,
        stderr: stderr().subarray(0, 8192).toString("utf8"),
      });
    const stdin = child.stdin;
    try {
      if (stdin === null) throw new Error("Missing fixture stdin pipe");
      await new Promise<void>((resolve, reject) => {
        stdin.write(firstLine, (cause) => (cause ? reject(cause) : resolve()));
      });
      await waitFor(() => expect(stdout(), diagnostic()).toBe(firstLine));
      await new Promise<void>((resolve, reject) => {
        stdin.write("second-é\n", (cause) =>
          cause ? reject(cause) : resolve(),
        );
      });
      await waitFor(() =>
        expect(stdout(), diagnostic()).toBe(firstLine + "second-é\n"),
      );
      await waitFor(() =>
        expect(
          stderr().equals(
            Buffer.concat([
              Buffer.from("fixture-ready\n"),
              Buffer.alloc(512 * 1024, "e"),
            ]),
          ),
          diagnostic(),
        ).toBe(true),
      );
      stdin.end();
      await expect(lifecycle.finished).resolves.toMatchObject({ code: 17 });
      expect(stdout()).toBe(firstLine + "second-é\neof\n");
    } finally {
      lifecycle.requestCleanup();
      await lifecycle.finished.catch(() => undefined);
    }
  },
);

it.skipIf(process.platform !== "win32").for([
  { shell: "powershell.exe", mode: "mcp" },
  { shell: "powershell.exe", mode: "-" },
  { shell: "pwsh.exe", mode: "mcp" },
  { shell: "pwsh.exe", mode: "-" },
] as const)(
  "$shell keeps caller stdin after raw $mode returns",
  async ({ shell, mode }, context) => {
    const powerShell7Path =
      shell === "pwsh.exe" ? requirePowerShell7(context) : undefined;
    const root = await createTestTempDirectory("rea-portable-caller-");
    await prepareLauncherProbe(root, "process.exitCode = 17;\n");
    const script = join(root, "rea.ps1").replaceAll("'", "''");
    const child = createWindowsOwnedCommand({
      WindowsOwnedProcess: await loadWindowsOwnedProcessClass(),
      command:
        shell === "powershell.exe"
          ? join(
              process.env.SystemRoot!,
              "System32/WindowsPowerShell/v1.0/powershell.exe",
            )
          : (powerShell7Path ?? shell),
      arguments: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `& '${script}' '${mode}'; if ($LASTEXITCODE -ne 17) { throw 'Expected probe child exit 17' }; [Console]::Out.WriteLine('launcher-returned'); $line = [Console]::ReadLine(); [Console]::Out.WriteLine('caller:' + $line); exit 0`,
      ],
      cwd: root,
      environment: process.env,
      stdin: "pipe",
    });
    const lifecycle = superviseWindowsOwnedProcess(child);
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      output.push(Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errors.push(Buffer.from(chunk));
    });
    const stdout = () => Buffer.concat(output).toString("utf8");
    const diagnostic = () =>
      Buffer.concat(errors).subarray(0, 8192).toString("utf8");
    try {
      await waitFor(() =>
        expect(stdout(), diagnostic()).toContain("launcher-returned"),
      );
      if (child.stdin === null) throw new Error("Missing caller stdin");
      await new Promise<void>((resolve, reject) => {
        child.stdin!.write("read-after-return\n", (cause) =>
          cause ? reject(cause) : resolve(),
        );
      });
      await waitFor(() =>
        expect(stdout(), diagnostic()).toContain("caller:read-after-return"),
      );
      child.stdin.end();
      await expect(lifecycle.finished).resolves.toMatchObject({ code: 0 });
    } finally {
      lifecycle.requestCleanup();
      await lifecycle.finished.catch(() => undefined);
    }
  },
);

it.skipIf(process.platform !== "win32").each(["powershell.exe", "pwsh.exe"])(
  "%s keeps console caller stdin after raw return",
  async (shell) => {
    const root = await createTestTempDirectory("rea-portable-console-");
    await prepareLauncherProbe(
      root,
      "if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) throw new Error('Expected inherited console handles'); process.exitCode = 17;\n",
    );
    const launcher = join(root, "rea.ps1").replaceAll("'", "''");
    const caller = `& '${launcher}' '-'; if ($LASTEXITCODE -ne 17) { throw 'Expected probe child exit 17' }; [Console]::Out.WriteLine('launcher-returned'); $line = [Console]::ReadLine(); [Console]::Out.WriteLine('caller:' + $line); exit 0`;
    const probe = `
      import { spawn } from "@lydell/node-pty";
      const terminal = spawn(process.argv[1], [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-Command", process.argv[2],
      ], { name: "xterm-256color", cols: 120, rows: 30,
        cwd: process.cwd(), env: process.env });
      let output = "", sent = false, exited = false;
      try {
        await new Promise((resolve, reject) => {
          terminal.onData((chunk) => {
            process.stdout.write(chunk);
            output += chunk;
            if (!sent && output.includes("launcher-returned")) {
              sent = true;
              terminal.write("console-after\\r");
            }
          });
          terminal.onExit(({ exitCode }) => {
            exited = true;
            setImmediate(() => {
              if (exitCode === 0 && output.includes("caller:console-after")) resolve();
              else reject(new Error("Console caller did not retain stdin: " + output));
            });
          });
        });
      } finally {
        if (!exited) terminal.kill();
      }
      // PTY exit and caller input are proved above. End node-pty's lingering
      // in-process worker; the outer verifier still owns the whole native job.
      await new Promise((resolve, reject) => {
        process.stdout.write("", (cause) => cause ? reject(cause) : resolve());
      });
      process.exit(0);
    `;
    const commands = await createVerifierCommands();
    try {
      const result = await executePortableCommand(
        commands,
        process.execPath,
        [
          "--input-type=module",
          "-e",
          probe,
          shell === "powershell.exe"
            ? join(
                process.env.SystemRoot!,
                "System32/WindowsPowerShell/v1.0/powershell.exe",
              )
            : shell,
          caller,
        ],
        {
          cwd: process.cwd(),
          env: process.env,
          timeout: 30_000,
          maxBuffer: 64 * 1024,
        },
      );
      expect(result.stdout).toContain("caller:console-after");
    } catch (cause) {
      if (cause instanceof Error) {
        throw new Error(
          `Console caller probe failed: ${JSON.stringify({
            stdout: "stdout" in cause ? cause.stdout : undefined,
            stderr: "stderr" in cause ? cause.stderr : undefined,
          })}`,
          { cause },
        );
      }
      throw cause;
    } finally {
      await commands.close();
    }
  },
);

it("keeps SDK probe descendants owned when verification fails", async () => {
  const root = await createTestTempDirectory("rea-portable-sdk-owner-");
  const activity = join(root, "descendant-activity");
  const server = join(root, "server.mjs");
  const worker = `setInterval(() => require("node:fs").appendFileSync(${JSON.stringify(activity)}, "active\\n"), 20);`;
  await writeFile(
    server,
    `
      import { spawn } from "node:child_process";
      import { existsSync } from "node:fs";
      import { createInterface } from "node:readline";
      import { setTimeout as delay } from "node:timers/promises";
      spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], { stdio: "ignore", windowsHide: true });
      const input = createInterface({ input: process.stdin });
      input.on("line", async (line) => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        let result = {};
        if (request.method === "initialize") result = {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: "ownership-fixture", version: "1" },
        };
        if (request.method === "tools/list") result = {
          tools: [{ name: "pipe_probe", inputSchema: { type: "object" } }],
        };
        if (request.method === "tools/call") {
          while (!existsSync(${JSON.stringify(activity)})) await delay(10);
          result = { isError: true, content: [{ type: "text", text: "controlled SDK probe failure" }] };
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      });
    `,
    "utf8",
  );
  const commands = await createVerifierCommands();
  try {
    await expect(
      executePortableCommand(
        commands,
        process.execPath,
        [
          join(process.cwd(), "scripts/lib/portable-mcp-probe.mjs"),
          "pipe",
          JSON.stringify({ command: process.execPath, args: [server] }),
        ],
        {
          cwd: process.cwd(),
          env: process.env,
          timeout: 10_000,
          maxBuffer: 64 * 1024,
        },
      ),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("controlled SDK probe failure"),
    });
    const settled = await readFile(activity, "utf8");
    expect(settled.length).toBeGreaterThan(0);
    await delay(200);
    expect(await readFile(activity, "utf8")).toBe(settled);
  } finally {
    await commands.close();
  }
});

it("resolves a regular PowerShell 7 past the Microsoft Store alias", () => {
  const restricted = String.raw`C:\Restricted\pwsh.exe`;
  const regular = String.raw`C:\Tools\PowerShell\pwsh.exe`;
  const environment = {
    LOCALAPPDATA: String.raw`C:\Users\dev\AppData\Local`,
    PATH: [
      String.raw`C:\Users\dev\AppData\Local\Microsoft\WindowsApps`,
      String.raw`C:\Restricted`,
      String.raw`C:\Tools\PowerShell`,
    ].join(";"),
  };
  const inspected: string[] = [];
  expect(
    resolvePowerShell7(environment, (path) => {
      inspected.push(path);
      if (path === restricted)
        throw Object.assign(new Error("permission denied"), {
          code: "EACCES",
        });
      return path === regular;
    }),
  ).toEqual({ kind: "found", path: regular });
  expect(inspected).toEqual([restricted, regular]);
});

it("skips pwsh cases locally and fails in CI without a non-Store PowerShell 7", () => {
  const environment = {
    LOCALAPPDATA: String.raw`C:\Users\dev\AppData\Local`,
    PATH: String.raw`C:\Users\dev\AppData\Local\Microsoft\WindowsApps`,
  };
  const inaccessible = () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  };
  expect(resolvePowerShell7(environment, inaccessible)).toEqual({
    kind: "skip",
  });
  expect(
    resolvePowerShell7({ ...environment, CI: "true" }, inaccessible),
  ).toEqual({
    kind: "missing-in-ci",
  });
});

it("falls back to the standard PowerShell 7 install location", () => {
  const installed = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
  expect(
    resolvePowerShell7(
      {
        PATH: String.raw`C:\Users\dev\AppData\Local\Microsoft\WindowsApps`,
        LOCALAPPDATA: String.raw`C:\Users\dev\AppData\Local`,
        ProgramFiles: String.raw`C:\Program Files`,
      },
      (path) => path === installed,
    ),
  ).toEqual({ kind: "found", path: installed });
});

it("skips through the test context without a non-Store PowerShell 7", () => {
  let skipped = false;
  expect(() =>
    requirePowerShell7(
      {
        skip: () => {
          skipped = true;
        },
      },
      { kind: "skip" },
    ),
  ).toThrow("PowerShell 7 test skipped");
  expect(skipped).toBe(true);
});

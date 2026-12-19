import { spawn } from "node:child_process";
import {
  chmod,
  readFile,
  writeFile,
  access,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { processHasStopped } from "../../tests/support/process/observePosixProcess.js";
import type { BoundedTerminalClose } from "../process/ExecFileBoundedOutput.js";
import * as boundedCommands from "../process/ExecFileBoundedOutput.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { err, ok } from "../domain/result.js";
import * as pythonRuntime from "./LinuxHopperPython.js";
import {
  callerTerminalAvailable,
  linuxHopperInstallDisclosure,
  linuxPackageTerminalShell,
  systemLinuxHopperInstallHost,
} from "./LinuxHopper.js";
import { setupInstallFailure } from "./SetupInstallFailure.js";

const debCommands = 2;

const missingPython = {
  interpreter: "/usr/bin/python3",
  version: [3, 14],
  library: {
    status: "unavailable",
    path: "/usr/lib/x86_64-linux-gnu/libpython3.14.so.1.0",
    reason: "No such file",
  },
} satisfies pythonRuntime.LinuxHopperPythonRuntime;
const readyPython = {
  ...missingPython,
  library: {
    status: "loadable",
    path: "/usr/lib/x86_64-linux-gnu/libpython3.14.so.1.0",
  },
} satisfies pythonRuntime.LinuxHopperPythonRuntime;
const terminalClose = (fd: number, reason: string): BoundedTerminalClose => ({
  handle: new OwnedFileHandle({
    fd,
    close: async () => undefined,
  } as FileHandle),
  cause: new Error(reason),
});

const commandSuccess = {
  exitCode: 0,
  stdout: "",
  stderr: "",
  outputTruncated: false,
};

const posixShellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'\\''`)}'`;

const packageInvocation = (
  executable: string,
  args: readonly string[],
  isRoot: boolean,
  interactive: boolean,
): readonly [string, readonly string[]] => {
  const timeoutArgs = [
    "--signal=TERM",
    "--kill-after=5s",
    "900s",
    executable,
    ...args,
  ];
  if (isRoot) return ["/usr/bin/timeout", timeoutArgs];
  if (!interactive)
    return [
      "/usr/bin/timeout",
      [
        "--signal=TERM",
        "--kill-after=5s",
        "900s",
        "pkexec",
        executable,
        ...args,
      ],
    ];
  const inner = [
    "/usr/bin/timeout",
    "--foreground",
    "--signal=TERM",
    "--kill-after=5s",
    "900s",
    "pkexec",
    executable,
    ...args,
  ]
    .map(posixShellQuote)
    .join(" ");
  return ["/bin/sh", ["-c", linuxPackageTerminalShell, "sh", inner]];
};

const interactiveCaller = async (): Promise<boolean> => {
  const probe = await callerTerminalAvailable();
  if (probe.available && probe.terminalClose !== undefined)
    throw probe.terminalClose.cause;
  return probe.available;
};

const boundedLaunchOptions = async (): Promise<
  | { readonly timeoutMs: number }
  | {
      readonly timeoutMs: number;
      readonly session: "inherit";
      readonly relayTerminal: true;
    }
> =>
  process.getuid?.() === 0 || !(await interactiveCaller())
    ? { timeoutMs: 15 * 60_000 }
    : {
        timeoutMs: 15 * 60_000,
        session: "inherit",
        relayTerminal: true,
      };

describe("Linux Hopper package runtime", () => {
  it("keeps an earlier hold when preparing the next package command throws", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi.spyOn(boundedCommands, "execFileBoundedOutput");
    command.mockResolvedValueOnce({
      ...commandSuccess,
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    });
    command.mockRejectedValueOnce(
      Object.assign(new Error("no space"), { code: "ENOSPC" }),
    );
    try {
      const result = await host.installPackage(
        "deb",
        "/tmp/rea test/hopper.deb",
      );
      expect(result).toMatchObject({
        status: "failed",
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
        failure: { exitCode: null, stderr: "no space" },
      });
      expect(command).toHaveBeenCalledTimes(2);
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("keeps a descendant on a successful package command", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue({
        ...commandSuccess,
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
        censusIncomplete: true,
      });
    try {
      const result = await host.installPackage(
        "rpm",
        "/tmp/rea test/hopper.rpm",
      );
      expect(result).toMatchObject({
        status: "installed",
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
        censusIncomplete: true,
      });
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("keeps a failed terminal close when the package command succeeds", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const close = terminalClose(4, "tty busy");
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue({ ...commandSuccess, terminalClose: close });
    try {
      const result = await host.installPackage(
        "rpm",
        "/tmp/rea test/hopper.rpm",
      );
      expect(result).toMatchObject({ status: "installed" });
      if (result.status !== "installed") return;
      expect(result.terminalCloses).toEqual([close]);
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("keeps every failed terminal close when a later package command fails", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const first = terminalClose(4, "first tty");
    const second = terminalClose(5, "second tty");
    const command = vi.spyOn(boundedCommands, "execFileBoundedOutput");
    command.mockResolvedValueOnce({
      ...commandSuccess,
      terminalClose: first,
    });
    command.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "locked",
      outputTruncated: false,
      terminalClose: second,
    });
    try {
      const result = await host.installPackage(
        "deb",
        "/tmp/rea test/hopper.deb",
      );
      expect(result.status).toBe("failed");
      if (result.status !== "failed") return;
      expect(result.terminalCloses).toEqual([first, second]);
      expect(result.failure).not.toHaveProperty("terminalCloses");
      expect(result.failure).not.toHaveProperty("terminalClose");
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("keeps an earlier descendant when a later package command fails", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi.spyOn(boundedCommands, "execFileBoundedOutput");
    command.mockResolvedValueOnce({
      ...commandSuccess,
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    });
    command.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "locked",
      outputTruncated: false,
    });
    try {
      const result = await host.installPackage(
        "deb",
        "/tmp/rea test/hopper.deb",
      );
      expect(result).toMatchObject({
        status: "failed",
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      });
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("keeps a descendant when the caller aborts after a successful package command", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const controller = new AbortController();
    const cause = new Error("caller aborted after install");
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockImplementation(async () => {
        controller.abort(cause);
        return {
          ...commandSuccess,
          unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
        };
      });
    try {
      const result = await host.installPackage(
        "rpm",
        "/tmp/rea test/hopper.rpm",
        { signal: controller.signal },
      );
      expect(result).toMatchObject({
        status: "cancelled",
        cause,
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      });
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("keeps a descendant when interpreter inspection fails after the archive command", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi.spyOn(boundedCommands, "execFileBoundedOutput");
    command.mockResolvedValueOnce({
      ...commandSuccess,
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    });
    command.mockResolvedValue(commandSuccess);
    const inspect = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockResolvedValue(
        err(
          new pythonRuntime.LinuxHopperPythonError(
            "query_failed",
            "Fixture interpreter unavailable",
          ),
        ),
      );
    try {
      const result = await host.installPackage(
        "deb",
        "/tmp/rea test/hopper.deb",
      );
      expect(result).toMatchObject({
        status: "runtime_unavailable",
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      });
      expect(command).toHaveBeenCalledTimes(debCommands);
    } finally {
      inspect.mockRestore();
      command.mockRestore();
      await host.close?.();
    }
  });

  it("preserves package path boundaries in the reported failed command", async () => {
    const directory = await createTestTempDirectory("rea-hopper-command-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const archive = "/tmp/rea test/hopper's package.rpm";
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue({
        exitCode: 1,
        stdout: "",
        stderr: "fixture failure",
        outputTruncated: false,
      });
    try {
      const result = await host.installPackage("rpm", archive);
      const args = command.mock.calls[0]?.[1] ?? [];
      const isRoot = process.getuid?.() === 0;
      const interactive = !isRoot && (await interactiveCaller());
      if (isRoot || !interactive) expect(args).toContain(archive);
      else {
        expect(args).not.toContain(archive);
        expect(args.join("\n")).toContain(
          "'/tmp/rea test/hopper'\\''s package.rpm'",
        );
      }
      expect(result).toMatchObject({ status: "failed" });
      if (result.status !== "failed") return;
      expect(result.failure.command).toContain("/tmp/rea test/hopper");
      expect(result.failure.command).toContain("package.rpm");
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it.each([
    {
      name: "installs and verifies the matching future Python library",
      inspections: [ok(missingPython), ok(readyPython)],
      packageCalls: debCommands + 1,
      status: "installed",
    },
    {
      name: "skips the extra APT command for an already loadable library",
      inspections: [ok(readyPython)],
      packageCalls: debCommands,
      status: "installed",
    },
    {
      name: "does not guess a package for an unknown library location",
      inspections: [
        ok({
          ...missingPython,
          library: { status: "unknown", reason: "No INSTSONAME" },
        } satisfies pythonRuntime.LinuxHopperPythonRuntime),
      ],
      packageCalls: debCommands,
      status: "runtime_unavailable",
    },
    {
      name: "rejects APT success when the library still cannot load",
      inspections: [ok(missingPython), ok(missingPython)],
      packageCalls: debCommands + 1,
      status: "runtime_unavailable",
    },
    {
      name: "preserves an interpreter inspection failure",
      inspections: [
        err(
          new pythonRuntime.LinuxHopperPythonError(
            "query_failed",
            "Fixture interpreter unavailable",
          ),
        ),
      ],
      packageCalls: debCommands,
      status: "runtime_unavailable",
    },
  ])("$name", async ({ inspections, packageCalls, status }) => {
    const directory = await createTestTempDirectory(
      "rea-linux-python-install-",
    );
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue(commandSuccess);
    const inspect = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockRejectedValue(new Error("Unexpected extra Python inspection"));
    for (const result of inspections) inspect.mockResolvedValueOnce(result);
    try {
      expect(
        await host.installPackage("deb", "/tmp/verified-hopper.deb"),
      ).toMatchObject({ status });
      expect(command).toHaveBeenCalledTimes(packageCalls);
      expect(inspect).toHaveBeenCalledTimes(inspections.length);
      if (packageCalls > debCommands) {
        const expected = packageInvocation(
          "apt-get",
          ["install", "-y", "libpython3.14"],
          process.getuid?.() === 0,
          await interactiveCaller(),
        );
        const actual = command.mock.calls[debCommands];
        expect(actual?.[0]).toBe(expected[0]);
        const actualArgs = actual?.[1] ?? [];
        if (process.getuid?.() !== 0 && (await interactiveCaller())) {
          expect(actualArgs.slice(0, expected[1].length)).toEqual(expected[1]);
          expect(actualArgs).toHaveLength(expected[1].length + 1);
        } else expect(actualArgs).toEqual(expected[1]);
      }
    } finally {
      try {
        await host.close?.();
      } finally {
        inspect.mockRestore();
        command.mockRestore();
      }
    }
  });

  it("preserves a failed runtime APT command and does not verify it as installed", async () => {
    const directory = await createTestTempDirectory(
      "rea-linux-python-failure-",
    );
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const failed = {
      exitCode: 67,
      stdout: "original package output",
      stderr: "original package error",
      outputTruncated: true,
    };
    const command = vi.spyOn(boundedCommands, "execFileBoundedOutput");
    for (let index = 0; index < debCommands; index++)
      command.mockResolvedValueOnce(commandSuccess);
    command.mockResolvedValueOnce(failed);
    const inspect = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockResolvedValue(ok(missingPython));
    try {
      expect(
        await host.installPackage("deb", "/tmp/verified-hopper.deb"),
      ).toMatchObject({ status: "failed", failure: failed });
      expect(command).toHaveBeenCalledTimes(debCommands + 1);
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await host.close?.();
      } finally {
        inspect.mockRestore();
        command.mockRestore();
      }
    }
  });
});

describe("Linux Hopper package mapping", () => {
  it.each([
    "/custom/libpython3.14.so.1.0",
    "/usr/lib/x86_64-linux-gnu/libpython3.14d.so.1.0",
    "/usr/lib/x86_64-linux-gnu/libpython3.13.so.1.0",
  ])("keeps an unproven APT mapping unknown: %s", async (path) => {
    const directory = await createTestTempDirectory("rea-python-package-map-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue(commandSuccess);
    const inspect = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockResolvedValue(
        ok({
          ...missingPython,
          library: { ...missingPython.library, path },
        }),
      );
    try {
      expect(
        await host.installPackage("deb", "/tmp/verified-hopper.deb"),
      ).toMatchObject({
        status: "runtime_unavailable",
        failure: {
          reason: "configuration_unknown",
          message: expect.stringContaining(path),
        },
      });
      expect(command).toHaveBeenCalledTimes(debCommands);
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await host.close?.();
      } finally {
        inspect.mockRestore();
        command.mockRestore();
      }
    }
  });
});

describe("Linux Hopper package transaction failures", () => {
  it.each(Array.from({ length: debCommands }, (_, index) => index + 1))(
    "stops after failed install transaction %i without inspecting Python",
    async (failing) => {
      const directory = await createTestTempDirectory(
        "rea-linux-install-failure-",
      );
      const host = systemLinuxHopperInstallHost(
        { XDG_CACHE_HOME: directory },
        async () => undefined,
      );
      const failed = {
        exitCode: 100,
        stdout: "",
        stderr: "transaction " + String(failing) + " failed",
        outputTruncated: false,
      };
      let calls = 0;
      const command = vi
        .spyOn(boundedCommands, "execFileBoundedOutput")
        .mockImplementation(async () =>
          ++calls === failing ? failed : commandSuccess,
        );
      const inspect = vi.spyOn(
        pythonRuntime,
        "inspectLinuxHopperPythonRuntime",
      );
      try {
        expect(
          await host.installPackage("deb", "/tmp/verified-hopper.deb"),
        ).toMatchObject({
          status: "failed",
          failure: { exitCode: 100, stderr: failed.stderr },
        });
        expect(command).toHaveBeenCalledTimes(failing);
        expect(inspect).not.toHaveBeenCalled();
      } finally {
        try {
          await host.close?.();
        } finally {
          inspect.mockRestore();
          command.mockRestore();
        }
      }
    },
  );
});

describe("Linux Hopper package cancellation and disclosure", () => {
  it.each([
    { phase: "before", commands: 0, inspections: 0 },
    { phase: "first transaction", commands: 1, inspections: 0 },
    { phase: "archive transaction", commands: debCommands, inspections: 0 },
    { phase: "query", commands: debCommands, inspections: 1 },
    { phase: "runtime transaction", commands: debCommands + 1, inspections: 1 },
    { phase: "verification", commands: debCommands + 1, inspections: 2 },
  ])(
    "honors cancellation at $phase without starting the next stage",
    async ({ phase, commands, inspections }) => {
      const directory = await createTestTempDirectory(
        "rea-python-install-cancel-",
      );
      const host = systemLinuxHopperInstallHost(
        { XDG_CACHE_HOME: directory },
        async () => undefined,
      );
      const controller = new AbortController();
      const cause = new Error("caller cancelled at " + phase);
      let commandCount = 0;
      let inspectionCount = 0;
      const command = vi
        .spyOn(boundedCommands, "execFileBoundedOutput")
        .mockImplementation(async () => {
          commandCount++;
          if (
            (phase === "first transaction" && commandCount === 1) ||
            (phase === "archive transaction" && commandCount === debCommands) ||
            (phase === "runtime transaction" &&
              commandCount === debCommands + 1)
          )
            controller.abort(cause);
          return commandSuccess;
        });
      const inspect = vi
        .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
        .mockImplementation(async (_environment, signal) => {
          expect(signal).toBe(controller.signal);
          inspectionCount++;
          if (
            phase === "query" ||
            (phase === "verification" && inspectionCount === 2)
          )
            controller.abort(cause);
          return ok(inspectionCount === 1 ? missingPython : readyPython);
        });
      if (phase === "before") controller.abort(cause);
      try {
        const result = await host.installPackage(
          "deb",
          "/tmp/verified-hopper.deb",
          {
            signal: controller.signal,
          },
        );
        expect(result).toEqual({ status: "cancelled", cause });
        if (result.status === "cancelled") expect(result.cause).toBe(cause);
        expect(command).toHaveBeenCalledTimes(commands);
        expect(inspect).toHaveBeenCalledTimes(inspections);
      } finally {
        try {
          await host.close?.();
        } finally {
          inspect.mockRestore();
          command.mockRestore();
        }
      }
    },
  );

  it("discloses the conditional privileged library install without returning probe code", () => {
    const disclosure = linuxHopperInstallDisclosure("deb", false);
    expect(disclosure.commands).toHaveLength(debCommands + 1);
    expect(disclosure.commands[debCommands]).toContain("script -q -e -c");
    expect(disclosure.commands[debCommands]).not.toContain("stty");
    expect(disclosure.commands[debCommands]).toContain("mkfifo");
    expect(disclosure.commands[debCommands]).toContain("setsid -w");
    expect(disclosure.commands[debCommands]).toContain("pkexec");
    expect(disclosure.commands[debCommands]).toContain("'apt-get'");
    expect(disclosure.commands[debCommands]).toContain("'install'");
    expect(disclosure.commands[debCommands]).toContain(
      "<libpython matching /usr/bin/python3, if not loadable>",
    );
    expect(disclosure.commands[debCommands]).toContain("--foreground");
    expect(linuxHopperInstallDisclosure("rpm", false).commands).toHaveLength(1);
  });

  it("authorizes without a terminal wrapper when the caller has no terminal", async () => {
    if (await interactiveCaller()) return;
    const directory = await createTestTempDirectory("rea-hopper-no-tty-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue(commandSuccess);
    try {
      await host.installPackage("rpm", "/tmp/verified-hopper.rpm");
      const args = command.mock.calls[0]?.[1] ?? [];
      expect(command.mock.calls[0]?.[0]).toBe("/usr/bin/timeout");
      if (process.getuid?.() === 0) expect(args).not.toContain("pkexec");
      else expect(args).toContain("pkexec");
      expect(args).not.toContain(linuxPackageTerminalShell);
      expect(command.mock.calls[0]?.[2]).not.toHaveProperty("relayTerminal");
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "a terminal interrupt does not stop a package command on its own tty",
    async () => {
      try {
        await access("/usr/bin/script");
        await access("/usr/bin/python3");
      } catch {
        return;
      }
      const directory = await createTestTempDirectory("rea-tty-int-");
      const marker = join(directory, "tty");
      const pidFile = join(directory, "pid");
      const shellDir = join(directory, "shell");
      const driver = String.raw`
import os, shutil, signal, sys, time, fcntl, termios
marker, pid_file, work = sys.argv[1], sys.argv[2], sys.argv[4]
def quote(value):
    return "'" + value.replace("'", "'\\''") + "'"
def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True
def stop(pid):
    if pid is None or pid <= 0:
        return
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
def joined(child_pid):
    deadline = time.time() + 3
    while time.time() < deadline:
        try:
            finished, _status = os.waitpid(child_pid, os.WNOHANG)
        except ChildProcessError:
            return True
        if finished == child_pid:
            return True
        time.sleep(0.05)
    return False
inner = "/usr/bin/timeout --foreground --signal=TERM --kill-after=5s 30s /bin/sh -c " + quote("tty > " + quote(marker) + "; echo $$ > " + quote(pid_file) + "; sleep 30")
leader, follower = os.openpty()
child = os.fork()
pid = None
try:
    if child == 0:
        os.close(leader)
        os.setsid()
        os.dup2(follower, 0)
        os.dup2(follower, 1)
        os.dup2(follower, 2)
        if follower > 2:
            os.close(follower)
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
        os.execv("/bin/sh", ["sh", "-c", sys.argv[3], "sh", inner, work])
    os.close(follower)
    deadline = time.time() + 5
    while time.time() < deadline:
        try:
            pid = int(open(pid_file).read().strip())
        except (FileNotFoundError, ValueError):
            pid = None
        if pid is not None and alive(pid):
            break
        time.sleep(0.05)
    else:
        raise SystemExit("inner command was not alive before the interrupt")
    os.write(leader, b"\x03")
    time.sleep(0.5)
    if not alive(pid):
        raise SystemExit("inner command exited after Ctrl+C")
    tty = open(marker).read().strip()
    if not tty.startswith("/dev/pts/"):
        raise SystemExit("controlling terminal was " + tty)
    print("alive")
finally:
    stop(pid)
    if child:
        if not joined(child):
            stop(child)
            try:
                os.waitpid(child, 0)
            except ChildProcessError:
                pass
    shutil.rmtree(work, ignore_errors=True)
`;
      const output = await new Promise<{
        readonly code: number | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve, reject) => {
        const child = spawn(
          "python3",
          [
            "-I",
            "-S",
            "-c",
            driver,
            marker,
            pidFile,
            linuxPackageTerminalShell,
            shellDir,
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
        child.on("error", reject);
        child.on("close", (code) =>
          resolve({
            code,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          }),
        );
      });
      expect(output.stderr, output.stdout).toBe("");
      expect(output.code, output.stderr).toBe(0);
      expect(output.stdout).toContain("alive");
    },
    15_000,
  );

  it.skipIf(process.platform !== "linux")(
    "authorizes the package command and stops descendants of that command",
    async () => {
      const directory = await createTestTempDirectory("rea-pkexec-stop-");
      const programFile = join(directory, "program");
      const childPidFile = join(directory, "child.pid");
      const pkexec = join(directory, "pkexec");
      const worker = join(directory, "worker");
      await writeFile(
        pkexec,
        `#!/bin/sh\nprintf '%s\\n' "$1" > ${JSON.stringify(programFile)}\nexec "$@"\n`,
      );
      await writeFile(
        worker,
        `#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1e9)' &\nprintf '%s\\n' "$!" > ${JSON.stringify(childPidFile)}\nwait\n`,
      );
      await chmod(pkexec, 0o755);
      await chmod(worker, 0o755);
      let child = Number.NaN;
      try {
        const output = await boundedCommands.execFileBoundedOutput(
          "/usr/bin/timeout",
          ["--signal=TERM", "--kill-after=2s", "8s", pkexec, worker],
          { env: process.env, limit: 64 * 1024, timeoutMs: 20_000 },
        );
        expect((await readFile(programFile, "utf8")).trim()).toBe(worker);
        child = Number((await readFile(childPidFile, "utf8")).trim());
        expect(Number.isInteger(child)).toBe(true);
        expect(await processHasStopped(child)).toBe(true);
        expect(output.exitCode).toBe(124);
      } finally {
        if (Number.isInteger(child))
          try {
            process.kill(child, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );
});

describe("Linux Hopper package completion window", () => {
  it("cancels a package transaction that reaches the completion window after the caller aborts", async () => {
    const directory = await createTestTempDirectory(
      "rea-package-window-cancel-",
    );
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const controller = new AbortController();
    const cause = new Error("caller cancelled during transaction");
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockImplementation(async () => {
        controller.abort(cause);
        return {
          exitCode: "SIGTERM",
          stdout: "",
          stderr: "locked",
          outputTruncated: false,
          stopped: "timeout",
          signalDelivered: true,
        };
      });
    try {
      expect(
        await host.installPackage("rpm", "/tmp/verified-hopper.rpm", {
          signal: controller.signal,
        }),
      ).toMatchObject({
        status: "cancelled",
        cause,
        failure: {
          exitCode: "SIGTERM",
          stderr: "locked",
          outputTruncated: false,
          completionWindow: {
            timeoutMs: 15 * 60_000,
            signalDelivered: true,
          },
        },
      });
      expect(command).toHaveBeenCalledTimes(1);
      expect(command.mock.calls[0]?.[2]).toEqual(
        expect.objectContaining(await boundedLaunchOptions()),
      );
      expect(command.mock.calls[0]?.[2]).not.toHaveProperty("signal");
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("reports a package transaction stopped by the completion window", async () => {
    const directory = await createTestTempDirectory("rea-package-window-stop-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue({
        exitCode: "SIGTERM",
        stdout: "",
        stderr: "locked",
        outputTruncated: false,
        stopped: "timeout",
        signalDelivered: true,
      });
    try {
      expect(
        await host.installPackage("rpm", "/tmp/verified-hopper.rpm"),
      ).toMatchObject({
        status: "failed",
        failure: {
          exitCode: "SIGTERM",
          stderr: "locked",
          completionWindow: {
            timeoutMs: 15 * 60_000,
            signalDelivered: true,
          },
        },
      });
      expect(command).toHaveBeenCalledTimes(1);
      expect(command.mock.calls[0]?.[2]).toEqual(
        expect.objectContaining(await boundedLaunchOptions()),
      );
      expect(command.mock.calls[0]?.[2]).not.toHaveProperty("signal");
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });
});

describe("Linux Hopper package failure during drain", () => {
  it("keeps a package manager exit status when the caller aborts during drain", async () => {
    const directory = await createTestTempDirectory("rea-package-window-exit-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const controller = new AbortController();
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockImplementation(async () => {
        controller.abort(new Error("caller aborted during drain"));
        return {
          exitCode: 100,
          stdout: "",
          stderr: "package not found",
          outputTruncated: false,
          stopped: "timeout",
          signalDelivered: false,
        };
      });
    try {
      expect(
        await host.installPackage("rpm", "/tmp/verified-hopper.rpm", {
          signal: controller.signal,
        }),
      ).toMatchObject({
        status: "failed",
        failure: {
          exitCode: 100,
          stderr: "package not found",
          completionWindow: {
            timeoutMs: 15 * 60_000,
            signalDelivered: false,
          },
        },
      });
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("treats GNU timeout status 124 as the completion window", async () => {
    const directory = await createTestTempDirectory("rea-package-window-124-");
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue({
        exitCode: 124,
        stdout: "",
        stderr: "timed out",
        outputTruncated: false,
      });
    try {
      const result = await host.installPackage(
        "rpm",
        "/tmp/verified-hopper.rpm",
      );
      expect(result.status).toBe("failed");
      if (result.status !== "failed") return;
      const privileged = !command.mock.calls[0]?.[1].some((arg: string) =>
        arg.includes("pkexec"),
      );
      expect(result.failure.completionWindow).toEqual({
        timeoutMs: 15 * 60_000,
        signalDelivered: privileged,
      });
      expect(result.failure.censusIncomplete).toBe(true);
      if (!privileged) {
        const reported = setupInstallFailure(
          "authorization_or_package_manager",
          {
            packageFailure: result.failure,
            platform: "linux",
          },
        );
        expect(reported.remediation).toContain(
          "REA could not confirm delivery of a stop signal.",
        );
        expect(reported.remediation).toContain(
          "The package-manager transaction may still be running.",
        );
      }
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it.each(["SIGKILL", 137] as const)(
    "keeps archive use unknown after a wrapped package command reports %s",
    async (exitCode) => {
      const directory = await createTestTempDirectory("rea-package-killed-");
      const host = systemLinuxHopperInstallHost(
        { XDG_CACHE_HOME: directory },
        async () => undefined,
      );
      const command = vi
        .spyOn(boundedCommands, "execFileBoundedOutput")
        .mockResolvedValue({
          exitCode,
          stdout: "",
          stderr: "configuration in progress",
          outputTruncated: false,
        });
      try {
        const result = await host.installPackage(
          "rpm",
          "/tmp/verified-hopper.rpm",
        );
        expect(result).toMatchObject({
          status: "failed",
          failure: { exitCode, censusIncomplete: true },
        });
        expect(result).not.toHaveProperty("failure.completionWindow");
      } finally {
        command.mockRestore();
        await host.close?.();
      }
    },
  );

  it("keeps a descendant reported with GNU timeout status 124", async () => {
    const directory = await createTestTempDirectory(
      "rea-package-window-124-hold-",
    );
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockResolvedValue({
        exitCode: 124,
        stdout: "",
        stderr: "timed out",
        outputTruncated: false,
        censusIncomplete: true,
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      });
    try {
      const result = await host.installPackage(
        "rpm",
        "/tmp/verified-hopper.rpm",
      );
      expect(result.status).toBe("failed");
      if (result.status !== "failed") return;
      expect(result.failure.completionWindow).toEqual({
        timeoutMs: 15 * 60_000,
        signalDelivered: !command.mock.calls[0]?.[1].some((arg: string) =>
          arg.includes("pkexec"),
        ),
      });
      expect(result.failure.censusIncomplete).toBe(true);
      expect(result.failure.unfinishedDescendants).toEqual([
        { pid: 4242, startTime: "100" },
      ]);
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });
});

describe("Linux Hopper cancellation during a completion window", () => {
  it("keeps the completion window when the caller aborts a wrapped timeout", async () => {
    const directory = await createTestTempDirectory(
      "rea-package-window-124-abort-",
    );
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const controller = new AbortController();
    const cause = new Error("caller aborted at wrapped timeout");
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockImplementation(async () => {
        controller.abort(cause);
        return {
          exitCode: 124,
          stdout: "",
          stderr: "timed out",
          outputTruncated: false,
        };
      });
    try {
      const result = await host.installPackage(
        "rpm",
        "/tmp/verified-hopper.rpm",
        { signal: controller.signal },
      );
      const privileged = !command.mock.calls[0]?.[1].some((arg: string) =>
        arg.includes("pkexec"),
      );
      expect(result).toMatchObject(
        privileged
          ? {
              status: "cancelled",
              cause,
              failure: {
                exitCode: 124,
                stderr: "timed out",
                completionWindow: {
                  timeoutMs: 15 * 60_000,
                  signalDelivered: true,
                },
              },
            }
          : {
              status: "failed",
              failure: {
                exitCode: 124,
                stderr: "timed out",
                censusIncomplete: true,
                completionWindow: {
                  timeoutMs: 15 * 60_000,
                  signalDelivered: false,
                },
              },
            },
      );
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });

  it("reports an undelivered package stop instead of a bare cancellation", async () => {
    const directory = await createTestTempDirectory(
      "rea-package-window-undelivered-",
    );
    const host = systemLinuxHopperInstallHost(
      { XDG_CACHE_HOME: directory },
      async () => undefined,
    );
    const controller = new AbortController();
    const command = vi
      .spyOn(boundedCommands, "execFileBoundedOutput")
      .mockImplementation(async () => {
        controller.abort(new Error("caller aborted after an undelivered stop"));
        return {
          exitCode: null,
          stdout: "",
          stderr: "",
          outputTruncated: false,
          stopped: "timeout",
          signalDelivered: false,
        };
      });
    try {
      expect(
        await host.installPackage("rpm", "/tmp/verified-hopper.rpm", {
          signal: controller.signal,
        }),
      ).toMatchObject({
        status: "failed",
        failure: {
          exitCode: null,
          completionWindow: {
            timeoutMs: 15 * 60_000,
            signalDelivered: false,
          },
        },
      });
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      command.mockRestore();
      await host.close?.();
    }
  });
});

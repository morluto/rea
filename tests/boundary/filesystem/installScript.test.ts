import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { spawn as spawnPty } from "@lydell/node-pty";
import { describe, expect, it } from "vitest";

import { runSettledConcurrent } from "../../../scripts/lib/verify-package-core.mjs";
import { writeCommandStub, writeExecutable } from "../../fixtures/shellStub.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const execFileAsync = promisify(execFile);

const UNSUPPORTED_NODE_RECOVERY_LINUX_X64 =
  "REA installation failed: Node.js 20.0.0 is unsupported.\n" +
  "\n" +
  "REA requires Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), or 26.12.1+. Install one via:\n" +
  "  nvm:  nvm install 24 && nvm use 24      (https://github.com/nvm-sh/nvm)\n" +
  "  fnm:  fnm install 24 && fnm use 24      (https://github.com/Schniz/fnm)\n" +
  "  Direct download for linux/x64:\n" +
  "    https://nodejs.org/dist/latest-v24.x/  (grab the linux-x64 tarball)\n" +
  "Then rerun this installer.\n";

describe("installer Node.js admission", () => {
  it.each(["22.23.4", "24.22.1", "26.12.1", "26.13.0", "24.22.1+build.5"])(
    "accepts supported Node %s without installing or replacing it",
    async (version) => {
      const fixture = await createFixture();
      const result = await runInstaller(
        fixture,
        ["--version", "0.3.0", "--dry-run"],
        {
          FAKE_NODE_VERSION: version,
        },
      );
      expect(result.stdout).toContain(`Runtime: Node.js ${version}`);
    },
  );

  it.each([
    "22.19.0",
    "22.23.3",
    "24.11.0",
    "24.22.0",
    "23.0.0",
    "26.0.0",
    "26.12.0",
    "26.12.1-rc.1",
  ])("rejects unsupported Node %s before invoking npm", async (version) => {
    const fixture = await createFixture();
    await expect(
      runInstaller(fixture, ["--version", "0.3.0"], {
        FAKE_NODE_VERSION: version,
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining(`Node.js ${version} is unsupported`),
    });
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("curl installer scenarios", () => {
  it("installs the environment-selected REA CLI without curl or a terminal", async () => {
    const fixture = await createFixture();
    await rm(join(fixture.bin, "curl"));
    const result = await runInstaller(fixture, [], {
      REA_VERSION: "0.3.0",
      PATH: fixture.bin,
    });
    expect(result.stdout).toContain("REA 0.3.0 is installed");
    expect(result.stdout).toContain("Run ");
    expect(await readFile(fixture.npmLog, "utf8")).toBe(
      `install --global --prefix ${join(fixture.home, ".local")} rea-agents@0.3.0\n`,
    );
    expect(await readFile(fixture.reaLog, "utf8")).toBe("--version\n");
    expect(await readdir(fixture.temporary)).toEqual([]);
  });

  it("plans an explicit pinned version without curl or an npm install", async () => {
    const fixture = await createFixture();
    await rm(join(fixture.bin, "curl"));
    const result = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--dry-run"],
      { PATH: fixture.bin },
    );
    expect(result.stdout).toContain("rea-agents@0.3.0");
    expect(result.stdout).toContain("no changes made");
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("plans the latest REA release without invoking npm", async () => {
    const fixture = await createFixture();
    const result = await runInstaller(fixture, ["--dry-run"], {
      FAKE_CURL_BODY: '{"tag_name":"rea-agents-0.4.1"}',
    });
    expect(result.stdout).toContain("Version: 0.4.1");
    expect(result.stdout).toContain("rea-agents@0.4.1");
    expect(result.stdout).toContain("no changes made");
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each([
    [
      "unsupported Node",
      ["--version", "0.3.0"],
      { FAKE_NODE_VERSION: "20.0.0" },
      UNSUPPORTED_NODE_RECOVERY_LINUX_X64,
    ],
    [
      "unreadable Node version",
      ["--version", "0.3.0"],
      { FAKE_NODE_VERSION: "invalid" },
      "REA installation failed: the active Node.js version could not be read. Check that node works and is on PATH, then retry.\n",
    ],
    [
      "release lookup",
      [],
      { FAKE_CURL_FAIL: "1" },
      "REA installation failed: the latest REA release could not be resolved. Check network access or pass --version VERSION, then retry.\n",
    ],
    [
      "release response",
      [],
      { FAKE_CURL_BODY: "not-json" },
      "REA installation failed: the release response was invalid. Retry later or pass --version VERSION.\n",
    ],
    [
      "release tag",
      [],
      { FAKE_CURL_BODY: '{"tag_name":"unrelated-1.0.0"}' },
      "REA installation failed: the latest release tag was invalid. Retry later or pass --version VERSION.\n",
    ],
    [
      "npm failure",
      ["--version", "0.3.0"],
      { FAKE_NPM_FAIL: "1" },
      "REA installation failed: npm could not install REA. Check registry access and npm permissions, then retry.\n",
    ],
    [
      "npm prefix",
      ["--version", "0.3.0"],
      { FAKE_PLATFORM: "Darwin", FAKE_NPM_PREFIX_FAIL: "1" },
      "REA installation failed: the npm global prefix could not be read. Repair the npm configuration, then retry.\n",
    ],
    [
      "missing installed command",
      ["--version", "0.3.0"],
      { FAKE_NPM_SKIP_BINARY: "1" },
      "REA installation failed: npm completed without installing the rea command. Check the npm global bin directory and PATH, then retry.\n",
    ],
    [
      "unreadable installed version",
      ["--version", "0.3.0"],
      { FAKE_REA_VERSION_FAIL: "1" },
      "REA installation failed: the installed REA version could not be read. Reinstall the requested version, then retry.\n",
    ],
    [
      "version mismatch",
      ["--version", "0.3.0"],
      { FAKE_REA_VERSION: "9.9.9" },
      "REA installation failed: installed version 9.9.9 does not match 0.3.0. Reinstall the requested version, then retry.\n",
    ],
  ] as const)(
    "fails closed with actionable recovery for %s",
    async (_name, args, overrides, message) => {
      const fixture = await createFixture();
      const failure = await runInstaller(fixture, args, overrides).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(Error);
      const stderr = String((failure as { stderr?: unknown }).stderr ?? "");
      expect(stderr).toBe(message);
      expect(await readdir(fixture.temporary)).toEqual([]);
    },
  );

  it("requires curl only for latest release lookup and does not invoke npm", async () => {
    const fixture = await createFixture();
    await rm(join(fixture.bin, "curl"));
    await expect(
      runInstaller(fixture, [], { PATH: fixture.bin }),
    ).rejects.toMatchObject({
      stderr:
        "REA installation failed: curl is required to look up the latest REA release. Install curl or pass --version VERSION, then retry.\n",
    });
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("installer reported version", () => {
  it.each(["0.3. 0", "0.3.\n0"])(
    "rejects a split version from the installed command: %j",
    async (version) => {
      const fixture = await createFixture();
      await expect(
        runInstaller(fixture, ["--version", "0.3.0"], {
          FAKE_REA_VERSION: version,
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          "installed REA version could not be read",
        ),
      });
    },
  );

  it("rejects an empty version from a successful installed command", async () => {
    const fixture = await createFixture();
    await expect(
      runInstaller(fixture, ["--version", "0.3.0"], { FAKE_REA_VERSION: "" }),
    ).rejects.toMatchObject({
      stderr:
        "REA installation failed: the installed REA version could not be read. Reinstall the requested version, then retry.\n",
    });
  });
});

describe("installer PATH report", () => {
  it("reports the unreachable installed command and its directory", async () => {
    const fixture = await createFixture();
    const result = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--no-setup"],
      { PATH: fixture.bin },
    );
    expect(result.stdout).toContain("REA 0.3.0 is installed");
    expect(result.stdout).toContain(
      `NOTE: the installed command is not on PATH: ${join(fixture.home, ".local/bin/rea")}\n`,
    );
    expect(result.stdout).toContain(
      `Add ${join(fixture.home, ".local/bin")} to PATH to run rea without a path.\n`,
    );
    expect(result.stderr).toBe("");
  });

  it("stays quiet when the installed command already resolves on PATH", async () => {
    const fixture = await createFixture();
    const result = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--no-setup"],
      {
        PATH: `${join(fixture.home, ".local/bin")}:${fixture.bin}`,
      },
    );
    expect(result.stdout).toContain("REA 0.3.0 is installed");
    expect(result.stdout).not.toContain(
      "NOTE: the installed command is not on PATH:",
    );
    expect(result.stderr).toBe("");
  });

  it("reports an earlier rea installation that shadows the new command", async () => {
    const fixture = await createFixture();
    const oldRea = join(fixture.bin, "rea");
    await writeExecutable(oldRea, "printf '0.2.0\\n'");
    const installDirectory = join(fixture.home, ".local/bin");
    const result = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--no-setup"],
      { PATH: [fixture.bin, installDirectory].join(delimiter) },
    );
    expect(result.stdout).toContain("REA 0.3.0 is installed");
    expect(result.stdout).toContain("NOTE: bare rea resolves to " + oldRea);
    expect(result.stderr).toBe("");
  });
});

describe("installer TTY fallback", () => {
  it.each([
    ["redirected stderr", "redirect", false, 0],
    ["a detached session with inherited terminal streams", "detach", false, 0],
    ["an interactive controlling terminal", "interactive", true, 0],
    ["an error during interactive setup", "interactive", true, 27],
  ] as const)(
    "handles %s",
    async (_description, mode, startsSetup, expectedExit) => {
      const fixture = await createFixture();
      const script = join(process.cwd(), "install.sh");
      const wrapper = `
      const { spawnSync } = require("node:child_process");
      const { openSync, closeSync } = require("node:fs");
      const [script, log, mode, ...args] = process.argv.slice(1);
      const stderr = mode === "redirect" ? openSync(log, "w") : "inherit";
      const child = spawnSync("/bin/bash", [script, ...args], {
        stdio: ["inherit", "inherit", stderr],
        detached: mode === "detach",
        env: process.env,
      });
      if (typeof stderr === "number") closeSync(stderr);
      process.exit(child.status ?? 1);
    `;
      let output = "";
      const terminal = spawnPty(
        process.execPath,
        [
          "-e",
          wrapper,
          script,
          fixture.installerStderrLog,
          mode,
          "--version",
          "0.3.0",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...installerEnvironment(fixture),
            TERM: "xterm-256color",
            FAKE_REA_SETUP_STATUS: String(expectedExit),
          },
          name: "xterm-256color",
          cols: 120,
          rows: 40,
        },
      );
      let timedOut = false;
      const exitCode = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => {
          timedOut = true;
          terminal.kill();
        }, 10_000);
        terminal.onData((data) => {
          output += data;
        });
        terminal.onExit(({ exitCode: code }) => {
          clearTimeout(timeout);
          if (timedOut)
            reject(
              new Error(`Installer PTY timed out after output: ${output}`),
            );
          else resolve(code);
        });
      });

      expect(exitCode, output).toBe(expectedExit);
      expect(output).toContain(
        startsSetup
          ? "Starting REA setup..."
          : `Run ${join(fixture.home, ".local/bin/rea")} setup to configure Hopper and agents.`,
      );
      expect(await readFile(fixture.reaLog, "utf8")).toBe(
        startsSetup ? "--version\nsetup\n" : "--version\n",
      );
      if (!startsSetup) expect(output).not.toContain("Starting REA setup...");
      expect(output).not.toContain("/dev/tty");
      if (mode === "redirect")
        expect(await readFile(fixture.installerStderrLog, "utf8")).toBe("");
    },
  );
});

describe("truncated installer download", () => {
  it("runs nothing from a download truncated after the npm install line", async () => {
    const fixture = await createFixture();
    const source = await readFile(join(process.cwd(), "install.sh"), "utf8");
    const installLine = source.indexOf('npm "${install_args[@]}" ||');
    expect(installLine).toBeGreaterThan(0);
    const truncated = join(fixture.home, "..", "install-truncated.sh");
    await writeFile(
      truncated,
      source.slice(0, source.indexOf("\n", installLine) + 1),
    );
    const failure: unknown = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--no-setup"],
      {},
      truncated,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(getProcessOutput(failure, "stdout")).toBe("");
    expect(getProcessOutput(failure, "stderr")).toContain("syntax error");
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe(
  "installer download truncated between commands",
  {
    tags: ["long-running"],
  },
  () => {
    it("runs nothing and prints nothing until the closing brace arrives", async () => {
      const source = await readFile(join(process.cwd(), "install.sh"));
      expect(source.subarray(0, 14).toString()).toBe("#!/bin/bash\n{\n");
      const groupOpen = source.indexOf("\n{\n") + 2;
      const groupEnd = source.lastIndexOf("\n}\n") + 2;
      expect(groupEnd).toBe(source.length - 1);
      expect(source.subarray(groupOpen, groupEnd).toString()).toContain(
        "set -euo pipefail",
      );
      const fixture = await createFixture();
      const offsets = Array.from(
        { length: source.length + 1 },
        (_, offset) => offset,
      ).filter(
        (offset) =>
          offset <= groupOpen + 1 ||
          offset >= source.length - 32 ||
          source.subarray(offset - 1, offset + 2).includes("\n") ||
          source.subarray(offset - 1, offset + 1).includes(";"),
      );
      expect(offsets.length).toBeGreaterThan(180);
      const failures: string[] = [];
      const check = async (offset: number): Promise<void> => {
        const result = await runPipedInstaller(
          fixture,
          source.subarray(0, offset),
          ["--dry-run"],
          { SECRET_TOKEN: "inherited-secret" },
        );
        const context = `truncated at byte ${offset} after ${JSON.stringify(
          source.subarray(Math.max(0, offset - 24), offset).toString(),
        )}`;
        if (offset >= groupEnd) {
          if (result.code !== 0 || !result.stdout.includes("no changes made"))
            failures.push(`${context}: complete script did not dry-run`);
          return;
        }
        if (result.stdout !== "")
          failures.push(`${context}: stdout ${JSON.stringify(result.stdout)}`);
        if (offset >= groupOpen) {
          if (result.code === 0) failures.push(`${context}: exit code 0`);
          if (!/syntax error|unexpected EOF/u.test(result.stderr))
            failures.push(
              `${context}: stderr ${JSON.stringify(result.stderr)}`,
            );
        } else if (result.code !== 0 || result.stderr !== "")
          failures.push(`${context}: preamble did not exit quietly`);
      };
      await runSettledConcurrent(
        offsets,
        Math.min(16, availableParallelism()),
        check,
      );
      expect(failures).toEqual([]);
      await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(fixture.reaLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);

describe("Linux user-prefix installer", () => {
  it.each([undefined, "", "relative-home"])(
    "rejects HOME=%j before planning an unintended installation",
    async (HOME) => {
      const fixture = await createFixture();
      await expect(
        runInstaller(fixture, ["--version", "0.3.0", "--dry-run"], { HOME }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Set HOME to the absolute path"),
      });
      await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("prints a runnable setup command when the home path contains spaces", async () => {
    const fixture = await createFixture();
    const result = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--no-setup"],
      { HOME: join(fixture.home, "home with spaces") },
    );
    const command =
      /^Run (.+) to configure Hopper and agents\.$/mu.exec(
        result.stdout,
      )?.[1] ?? "";
    expect(command).not.toBe("");
    await execFileAsync("/bin/bash", ["-c", command], {
      env: installerEnvironment(fixture),
    });
    expect(await readFile(fixture.reaLog, "utf8")).toBe("--version\nsetup\n");
  });

  it("prints the executed arguments as a reusable command with shell metacharacters", async () => {
    const fixture = await createFixture();
    const home = join(fixture.home, "home with 'quotes' $cash; [glob]");
    const argvLog = join(fixture.home, "npm-argv.log");
    const overrides = { HOME: home, FAKE_NPM_ARGV_LOG: argvLog };
    const plan = await runInstaller(
      fixture,
      ["--version", "0.3.0", "--dry-run"],
      overrides,
    );
    await expect(readFile(argvLog)).rejects.toMatchObject({ code: "ENOENT" });
    const command = /^  Command: (.+)$/mu.exec(plan.stdout)?.[1];
    expect(command).toBeDefined();
    const printed = await execFileAsync("/bin/bash", [
      "-c",
      `npm() { printf '%s\\0' "$@"; }\n${command}`,
    ]);
    const installed = await runInstaller(
      fixture,
      ["--version", "0.3.0"],
      overrides,
    );
    expect(installed.stdout).toContain(`  Command: ${command}\n`);
    expect(printed.stdout.split("\0")).toEqual([
      "install",
      "--global",
      "--prefix",
      join(home, ".local"),
      "rea-agents@0.3.0",
      "",
    ]);
    expect((await readFile(argvLog)).toString()).toBe(printed.stdout);
  });
});

describe("native macOS installer", () => {
  it.each(["", "relative", "/prefix\n/second"])(
    "rejects an unusable Darwin npm prefix before installation: %j",
    async (prefix) => {
      const fixture = await createFixture();
      await expect(
        runInstaller(fixture, ["--version", "0.3.0", "--dry-run"], {
          FAKE_PLATFORM: "Darwin",
          FAKE_NPM_PREFIX: prefix,
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("npm global prefix could not be read"),
      });
      expect(await readFile(fixture.npmLog, "utf8")).toBe("prefix --global\n");
    },
  );

  it("installs on Darwin with an empty prefix argument array", async () => {
    const fixture = await createFixture();
    const result = await runInstaller(fixture, ["--version", "0.3.0"], {
      FAKE_PLATFORM: "Darwin",
      FAKE_NPM_PREFIX: join(fixture.home, "npm global prefix"),
    });
    expect(result.stdout).toContain(
      "  Command: npm install --global rea-agents@0.3.0\n",
    );
    expect(result.stdout).toContain("REA 0.3.0 is installed");
    expect(await readFile(fixture.npmLog, "utf8")).toBe(
      "prefix --global\ninstall --global rea-agents@0.3.0\n",
    );
    expect(await readFile(fixture.reaLog, "utf8")).toBe("--version\n");
    expect(await readdir(fixture.temporary)).toEqual([]);
  });
});

describe("installer semantic version parsing", () => {
  it("rejects an explicitly empty version instead of selecting latest", async () => {
    const fixture = await createFixture();
    await expect(
      runInstaller(fixture, ["--version", "", "--dry-run"]),
    ).rejects.toMatchObject({
      stdout: "",
      stderr:
        "REA installation failed: version must be an exact semantic version.\n",
    });
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each([
    "1.2.3-01",
    "1.2.3-$(printf unexpected)",
    '1.2.3-"; printf unexpected; #',
  ])(
    "rejects malformed semantic versions before invoking npm: %s",
    async (version) => {
      const fixture = await createFixture();
      await expect(
        runInstaller(fixture, ["--version", version, "--dry-run"]),
      ).rejects.toMatchObject({
        stdout: "",
        stderr:
          "REA installation failed: version must be an exact semantic version.\n",
      });
      await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("rejects valid build metadata before printing a plan or invoking npm", async () => {
    const fixture = await createFixture();
    const failure = await runInstaller(fixture, [
      "--version",
      "1.2.3+build.01",
      "--dry-run",
    ]).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(Error);
    const stderr = getProcessOutput(failure, "stderr");
    expect(stderr).toBe(
      "REA installation failed: npm cannot install an exact version with build metadata. Pass a version without build metadata, then retry.\n",
    );
    expect(getProcessOutput(failure, "stdout")).not.toContain(
      "REA install plan",
    );
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("accepts a valid prerelease version without build metadata", async () => {
    const fixture = await createFixture();
    const result = await runInstaller(fixture, [
      "--version",
      "1.2.3-alpha.0",
      "--dry-run",
    ]);
    expect(result.stdout).toContain("Version: 1.2.3-alpha.0");
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects build metadata in the latest release tag before printing a plan", async () => {
    const fixture = await createFixture();
    const failure = await runInstaller(fixture, [], {
      FAKE_CURL_BODY: '{"tag_name":"rea-agents-1.2.3+build.01"}',
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(getProcessOutput(failure, "stderr")).toBe(
      "REA installation failed: npm cannot install an exact version with build metadata. Pass a version without build metadata, then retry.\n",
    );
    expect(getProcessOutput(failure, "stdout")).not.toContain(
      "REA install plan",
    );
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects an invalid semantic version from the latest release tag", async () => {
    const fixture = await createFixture();
    await expect(
      runInstaller(fixture, [], {
        FAKE_CURL_BODY: '{"tag_name":"rea-agents-1.2.3-01"}',
      }),
    ).rejects.toMatchObject({
      stderr:
        "REA installation failed: the latest release tag was invalid. Retry later or pass --version VERSION.\n",
    });
    await expect(readFile(fixture.npmLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

interface InstallerFixture {
  readonly home: string;
  readonly bin: string;
  readonly temporary: string;
  readonly npmLog: string;
  readonly reaLog: string;
  readonly installerStderrLog: string;
}

const getProcessOutput = (
  failure: unknown,
  stream: "stdout" | "stderr",
): string => {
  if (!(failure instanceof Error)) return "";
  if (stream === "stdout" && "stdout" in failure) {
    return typeof failure.stdout === "string" ? failure.stdout : "";
  }
  if (stream === "stderr" && "stderr" in failure) {
    return typeof failure.stderr === "string" ? failure.stderr : "";
  }
  return "";
};

const createFixture = async (): Promise<InstallerFixture> => {
  const root = await createTestTempDirectory("rea-install-test-");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const temporary = join(root, "tmp");
  const npmLog = join(root, "npm.log");
  const reaLog = join(root, "rea.log");
  const installerStderrLog = join(root, "installer.stderr.log");
  await Promise.all([mkdir(home), mkdir(bin), mkdir(temporary)]);
  await Promise.all([
    writeCommandStub(
      join(bin, "uname"),
      '#!/bin/sh\n[ "$1" = "-m" ] && echo x86_64 || printf \'%s\\n\' "${FAKE_PLATFORM:-Linux}"\n',
    ),
    writeCommandStub(
      join(bin, "node"),
      `#!/bin/sh
if [ "$1" = "-p" ]; then printf '%s\n' "\${FAKE_NODE_VERSION:-24.22.1}"; else exec ${shellQuote(process.execPath)} "$@"; fi
`,
    ),
    writeCommandStub(
      join(bin, "npm"),
      `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_NPM_LOG"
if [ -n "\${FAKE_NPM_ARGV_LOG:-}" ]; then printf '%s\\0' "$@" > "$FAKE_NPM_ARGV_LOG"; fi
[ "$1" = "prefix" ] && { [ "\${FAKE_NPM_PREFIX_FAIL:-}" = "1" ] && exit 1; printf '%s\n' "$FAKE_NPM_PREFIX"; exit 0; }
[ "\${FAKE_NPM_FAIL:-}" = "1" ] && exit 1
prefix="$HOME/.local"
[ "\${FAKE_PLATFORM:-Linux}" = "Darwin" ] && prefix="$FAKE_NPM_PREFIX"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then shift; prefix="$1"; fi
  shift
done
[ "\${FAKE_NPM_SKIP_BINARY:-}" = "1" ] && exit 0
mkdir -p "$prefix/bin"
cp "$FAKE_REA_SOURCE" "$prefix/bin/rea"
chmod +x "$prefix/bin/rea"
`,
    ),
    writeCommandStub(
      join(bin, "curl"),
      `#!/bin/sh
[ "\${FAKE_CURL_FAIL:-}" = "1" ] && exit 1
if [ -n "\${FAKE_CURL_BODY:-}" ]; then printf '%s' "$FAKE_CURL_BODY"; else printf '%s' '{"tag_name":"rea-agents-0.3.0"}'; fi
`,
    ),
    writeExecutable(
      join(bin, "rea-source"),
      `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_REA_LOG"
[ "\${FAKE_REA_VERSION_FAIL:-}" = "1" ] && exit 1
[ "$1" = "--version" ] && printf '%s\n' "\${FAKE_REA_VERSION-0.3.0}"
[ "$1" = "setup" ] && exit "\${FAKE_REA_SETUP_STATUS:-0}"
exit 0
`,
    ),
    ...["chmod", "cp", "dirname", "mkdir", "tr"].map(async (command) => {
      const target = await hostExecutable(command);
      if (target === undefined)
        throw new Error(
          `The installer test fixture needs ${command} on PATH or in /usr/bin or /bin.`,
        );
      await symlink(target, join(bin, command));
    }),
  ]);
  return { home, bin, temporary, npmLog, reaLog, installerStderrLog };
};

const hostExecutable = async (command: string): Promise<string | undefined> => {
  const directories = [
    ...new Set([
      ...(process.env.PATH ?? "")
        .split(delimiter)
        .filter((entry) => entry.length > 0 && isAbsolute(entry)),
      "/usr/bin",
      "/bin",
    ]),
  ];
  for (const directory of directories) {
    const candidate = join(directory, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
};

const installerEnvironment = (
  fixture: InstallerFixture,
): Record<string, string> => ({
  HOME: fixture.home,
  TMPDIR: fixture.temporary,
  PATH: `${fixture.bin}:/usr/bin:/bin`,
  FAKE_NPM_LOG: fixture.npmLog,
  FAKE_REA_LOG: fixture.reaLog,
  FAKE_REA_SOURCE: join(fixture.bin, "rea-source"),
  FAKE_NPM_PREFIX: join(fixture.home, ".npm-global"),
});

const runInstaller = async (
  fixture: InstallerFixture,
  args: readonly string[] = [],
  overrides: Readonly<NodeJS.ProcessEnv> = {},
  script = join(process.cwd(), "install.sh"),
): Promise<{ readonly stdout: string; readonly stderr: string }> =>
  execFileAsync("/bin/bash", [script, ...args], {
    env: { ...installerEnvironment(fixture), ...overrides },
  });

const runPipedInstaller = async (
  fixture: InstallerFixture,
  source: Uint8Array,
  args: readonly string[],
  overrides: Readonly<Record<string, string>> = {},
): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> =>
  new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", ["-s", "--", ...args], {
      env: {
        ...installerEnvironment(fixture),
        ...overrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(source);
  });

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'"'"'`)}'`;

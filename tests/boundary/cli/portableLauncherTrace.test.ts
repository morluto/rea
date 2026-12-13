import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { processTest } from "../../support/process/processFixture.js";

const WINDOWS_POWERSHELL = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const createLauncherFixture = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "rea-portable-trace-"));
  await mkdir(join(root, "runtime"), { recursive: true });
  await mkdir(join(root, "app", "scripts"), { recursive: true });
  await copyFile(process.execPath, join(root, "runtime", "node.exe"));
  await copyFile(
    join(process.cwd(), "scripts", "lib", "portable-node-bootstrap.mjs"),
    join(root, "runtime", "launch.mjs"),
  );
  await copyFile(
    join(process.cwd(), "scripts", "lib", "portable-launcher.ps1"),
    join(root, "rea.ps1"),
  );
  await writeFile(
    join(root, "app", "scripts", "rea.mjs"),
    'console.error(JSON.stringify({ portable_pipe_fixture: { event: "fixture_started" } }));\n',
    "utf8",
  );
  return root;
};

describe.runIf(process.platform === "win32")(
  "portable PowerShell launcher hop tracing",
  () => {
    processTest(
      "emits ordered launcher hop events before the child entry when REA_PORTABLE_LAUNCHER_TRACE=1",
      async ({ processes }) => {
        const root = await createLauncherFixture();
        try {
          const result = await processes.run(
            WINDOWS_POWERSHELL,
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              join(root, "rea.ps1"),
              "mcp",
            ],
            {
              input: "",
              env: {
                ...process.env,
                REA_PORTABLE_LAUNCHER_TRACE: "1",
              },
              windowsHide: true,
            },
          );
          expect(result.exitCode).toBe(0);
          const events = result.stderr
            .split(/\r?\n/u)
            .filter((line) => line.trim().length > 0)
            .map(
              (line) =>
                JSON.parse(line) as {
                  portable_launcher?: { event: string };
                  portable_pipe_fixture?: { event: string };
                },
            );

          const launcherEvents = events
            .map((entry) => entry.portable_launcher?.event)
            .filter((event): event is string => event !== undefined);
          expect(launcherEvents).toEqual([
            "ps1_started",
            "ps1_spawning_node",
            "ps1_node_started",
            "bootstrap_started",
            "bootstrap_importing_entry",
          ]);

          const lastLauncherIndex = events.findLastIndex(
            (entry) => "portable_launcher" in entry,
          );
          const fixtureIndex = events.findIndex(
            (entry) => entry.portable_pipe_fixture?.event === "fixture_started",
          );
          expect(fixtureIndex).toBeGreaterThan(lastLauncherIndex);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    processTest(
      "emits no launcher trace lines when REA_PORTABLE_LAUNCHER_TRACE is unset",
      async ({ processes }) => {
        const root = await createLauncherFixture();
        try {
          const env = { ...process.env };
          delete env.REA_PORTABLE_LAUNCHER_TRACE;
          const result = await processes.run(
            WINDOWS_POWERSHELL,
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              join(root, "rea.ps1"),
              "mcp",
            ],
            {
              input: "",
              env,
              windowsHide: true,
            },
          );
          expect(result.exitCode).toBe(0);
          expect(result.stderr.trim()).toBe(
            JSON.stringify({
              portable_pipe_fixture: { event: "fixture_started" },
            }),
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);

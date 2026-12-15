import { once } from "node:events";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect } from "vitest";
import { prepareLauncherProbe } from "../../fixtures/portableLauncher.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

const WINDOWS_POWERSHELL = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const createLauncherFixture = async (): Promise<string> => {
  const root = await createTestTempDirectory("rea-portable-trace-");
  await prepareLauncherProbe(
    root,
    'console.error(JSON.stringify({ portable_pipe_fixture: { event: "fixture_started" } }));\n',
  );
  return root;
};

describe.runIf(process.platform === "win32")(
  "portable PowerShell launcher hop tracing",
  () => {
    processTest(
      "emits ordered launcher hop events while the parent keeps raw stdin open",
      async ({ processes }) => {
        const root = await createLauncherFixture();
        const child = processes.spawn(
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
            env: {
              ...process.env,
              REA_PORTABLE_LAUNCHER_TRACE: "1",
            },
            windowsHide: true,
          },
        );
        // The SDK keeps this pipe open while it waits for the launcher.
        child.stdout.resume();
        const [[exitCode], stderr] = await Promise.all([
          once(child, "close"),
          text(child.stderr),
        ]);
        expect(exitCode, stderr).toBe(0);
        const events = stderr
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
          "ps1_arguments_ready",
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
      },
    );

    processTest(
      "emits no launcher trace lines when REA_PORTABLE_LAUNCHER_TRACE is unset",
      async ({ processes }) => {
        const root = await createLauncherFixture();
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
      },
    );
  },
);

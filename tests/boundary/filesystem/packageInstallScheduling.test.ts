import { join } from "node:path";
import { expect, it } from "vitest";
import {
  tarballEnvironment,
  verifyPackageInstall,
} from "../../../scripts/verify-package-install.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const oldSpace = "--max-old-space-size=1024";
const callerChoice = "--max-semi-space-size=24";

const macOS = { GITHUB_ACTIONS: "true", RUNNER_OS: "macOS" };
const linuxArm64 = {
  GITHUB_ACTIONS: "true",
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "ARM64",
};
const linuxOptions = `${oldSpace} --import=file:///fixture.mjs`;

it.each([
  [macOS, undefined, "4", "--max-semi-space-size=16"],
  [macOS, oldSpace, "4", `--max-semi-space-size=16 ${oldSpace}`],
  [macOS, callerChoice, "4", `--max-semi-space-size=16 ${callerChoice}`],
  [linuxArm64, linuxOptions, "2", `--max-semi-space-size=16 ${linuxOptions}`],
  [linuxArm64, undefined, "2", "--max-semi-space-size=16"],
  [linuxArm64, callerChoice, "2", `--max-semi-space-size=16 ${callerChoice}`],
  [{ ...linuxArm64, RUNNER_ARCH: "X64" }, oldSpace, "2", oldSpace],
  [{ ...linuxArm64, RUNNER_OS: "Windows" }, oldSpace, "2", oldSpace],
  [{ ...linuxArm64, GITHUB_ACTIONS: "false" }, oldSpace, "2", oldSpace],
  [{ ...macOS, RUNNER_OS: "Linux" }, oldSpace, "2", oldSpace],
  [{ ...macOS, GITHUB_ACTIONS: "false" }, oldSpace, "2", oldSpace],
])(
  "scopes package install and repack settings to npm (%j, NODE_OPTIONS %s)",
  async (runner, inherited, workers, nodeOptions) => {
    const workspace = await createTestTempDirectory("rea-install-");
    const environment = Object.freeze({
      ...runner,
      ...(inherited === undefined ? {} : { NODE_OPTIONS: inherited }),
      UV_THREADPOOL_SIZE: "2",
      HOME: workspace,
    });
    expect(tarballEnvironment(environment)).toEqual({
      ...environment,
      NODE_OPTIONS: nodeOptions,
    });
    const calls: string[] = [];
    const probes: string[] = [];
    await verifyPackageInstall({
      workspace,
      prefix: join(workspace, "prefix"),
      installSpec: "fixture.tgz",
      environment,
      commands: {
        async execNpm(args: string[], { env }: { env: NodeJS.ProcessEnv }) {
          const macRepack = runner === macOS && args[0] === "pack";
          const armRepack = runner === linuxArm64 && args[0] === "pack";
          const semiSpace = armRepack ? "4" : "8";
          const npmWorkers =
            args[0] === "install" ? workers : environment.UV_THREADPOOL_SIZE;
          expect(env).toEqual({
            ...environment,
            NODE_OPTIONS:
              macRepack || runner === linuxArm64
                ? [`--max-semi-space-size=${semiSpace}`, inherited]
                    .filter(Boolean)
                    .join(" ")
                : nodeOptions,
            UV_THREADPOOL_SIZE: macRepack ? "1" : npmWorkers,
          });
          if (args[0] === "install") {
            const optionalFree = args.includes("--omit=optional");
            expect(args).toEqual(
              expect.arrayContaining([
                "--global",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "fixture.tgz",
              ]),
            );
            expect(args.includes("--prefer-offline")).toBe(optionalFree);
            expect(args.includes("--omit=dev")).toBe(!optionalFree);
            expect(args.includes("--install-strategy=nested")).toBe(
              !optionalFree,
            );
            calls.push(optionalFree ? "optional-free" : "install");
          } else {
            calls.push(args[0]!);
          }
          return { stdout: "fixture.tgz" };
        },
        async run(cli: string, _args: string[], env: NodeJS.ProcessEnv) {
          expect(env).toEqual(environment);
          probes.push(
            cli.includes("prefix-no-optional") ? "fallback" : "alias",
          );
          return "setup";
        },
        async exec(
          _command: string,
          args: string[],
          { env }: { env: NodeJS.ProcessEnv },
        ) {
          expect(env).toEqual(environment);
          const available = !args.join(" ").includes("prefix-no-optional");
          probes.push(available ? "present" : "absent");
          return { stdout: JSON.stringify({ available }) };
        },
      },
    });
    expect(calls).toEqual(["install", "optional-free", "pack"]);
    expect(probes.sort()).toEqual(["absent", "alias", "fallback", "present"]);
  },
);

it.each([false, true])(
  "settles both macOS probes and keeps serial failure order elsewhere (without optional PTY: %s)",
  async (fallback) => {
    const workspace = await createTestTempDirectory("rea-install-");
    const help = new Error("help failed");
    const capability = new Error("capability failed");
    const npm: string[] = [];
    const probes: Error[] = [];
    const verification = verifyPackageInstall({
      workspace,
      prefix: join(workspace, "prefix"),
      installSpec: "fixture.tgz",
      environment: { HOME: workspace },
      commands: {
        async execNpm(args: string[]) {
          npm.push(
            args.includes("--omit=optional") ? "optional-free" : args[0]!,
          );
          return { stdout: "fixture.tgz" };
        },
        async run(cli: string) {
          if (cli.includes("prefix-no-optional") !== fallback) return "setup";
          await new Promise<void>((resolve) => setImmediate(resolve));
          probes.push(help);
          throw help;
        },
        async exec(_command: string, args: string[]) {
          const optionalFree = args.join(" ").includes("prefix-no-optional");
          if (optionalFree !== fallback)
            return { stdout: JSON.stringify({ available: !optionalFree }) };
          probes.push(capability);
          throw capability;
        },
      },
    });
    if (process.platform === "darwin") {
      await expect(verification).rejects.toMatchObject({
        errors: [capability, help],
      });
      expect(probes).toEqual([capability, help]);
      expect(npm).toEqual(
        fallback ? ["install", "optional-free"] : ["install"],
      );
    } else {
      const first = fallback ? capability : help;
      await expect(verification).rejects.toBe(first);
      expect(probes).toEqual([first]);
    }
  },
);

import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyPackageInstall } from "../../../scripts/verify-package-install.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each([
  ["true", "macOS", "4", "--max-semi-space-size=16 --max-old-space-size=1024"],
  ["true", "Linux", "2", "--max-old-space-size=1024"],
  ["false", "macOS", "2", "--max-old-space-size=1024"],
])(
  "scopes package install and repack settings to npm (Actions %s, %s)",
  async (actions, os, workers, nodeOptions) => {
    const workspace = await createTestTempDirectory("rea-install-");
    const environment = Object.freeze({
      GITHUB_ACTIONS: actions,
      RUNNER_OS: os,
      NODE_OPTIONS: "--max-old-space-size=1024",
      UV_THREADPOOL_SIZE: "2",
      HOME: workspace,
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
          expect(env).toEqual({
            ...environment,
            NODE_OPTIONS: nodeOptions,
            UV_THREADPOOL_SIZE:
              args[0] === "install" ? workers : environment.UV_THREADPOOL_SIZE,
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

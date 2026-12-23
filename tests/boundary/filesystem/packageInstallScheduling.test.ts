import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyPackageInstall } from "../../../scripts/verify-package-install.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each([
  ["true", "macOS", "4"],
  ["true", "Linux", "2"],
  ["false", "macOS", "2"],
])(
  "scopes package install workers to npm (Actions %s, %s)",
  async (actions, os, workers) => {
    const workspace = await createTestTempDirectory("rea-install-");
    const environment = Object.freeze({
      GITHUB_ACTIONS: actions,
      RUNNER_OS: os,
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
          if (args[0] === "install") {
            expect(env).toEqual({
              ...environment,
              UV_THREADPOOL_SIZE: workers,
            });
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
            expect(env).toEqual(environment);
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

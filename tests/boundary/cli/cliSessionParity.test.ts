import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  cliProcessEnvironment,
  cliTest,
  definedCliEnvironment,
} from "../../support/cli/cliFixture.js";

cliTest.for([
  { name: "a formatted version report", arguments: ["--version", "--json"] },
  {
    name: "a project-scoped Amp registration refusal",
    arguments: ["mcp", "add", "--no-global", "--agent", "amp", "--json"],
  },
  {
    name: "a rejected output combination",
    arguments: ["capabilities", "--json", "--token-limit", "5"],
  },
  {
    name: "a command reading absent stdin",
    arguments: ["compare-wasm-interfaces", "-", "--json"],
  },
])(
  "the file session reports $name exactly as a fresh process does",
  async ({ arguments: arguments_ }, { cli, cliCommandSession }) => {
    const environment = { REA_LOG_LEVEL: "silent" };
    const fresh = await cli.run({
      arguments: arguments_,
      environment,
      freshProcess: true,
    });
    const shared = await cliCommandSession.run({
      arguments: arguments_,
      cwd: process.cwd(),
      environment: definedCliEnvironment(cliProcessEnvironment(environment)),
    });
    expect(fresh.stdout + fresh.stderr).not.toBe("");
    expect(shared).toStrictEqual(fresh);
  },
);

cliTest(
  "loads the complete CLI only when a session command needs it",
  async ({ cliCommandSession }) => {
    const home = await createTestTempDirectory("rea-session-imports-");
    const marker = join(home, "complete-cli");
    const hook = `import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
registerHooks({ load(url, context, next) {
  if (url.endsWith("/dist/cli-runtime/cli.js")) writeFileSync(${JSON.stringify(marker)}, "loaded");
  return next(url, context);
} });`;
    const environment = definedCliEnvironment(
      cliProcessEnvironment(
        {
          NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}`,
        },
        undefined,
        home,
      ),
    );
    const run = (args: string[]) =>
      cliCommandSession.run({ arguments: args, cwd: home, environment });
    const version = await run(["--version"]);
    expect(version.exitCode, version.stderr).toBe(0);
    const worker = cliCommandSession.processId();
    expect(worker).toEqual(expect.any(Number));
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const index = await run(["completions", "--llms"]);
    expect(index.exitCode, index.stderr).toBe(0);
    expect(index.stdout).toContain("`rea analyze <path>`");
    expect(cliCommandSession.processId()).toBe(worker);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const manifest = await run(["completions", "--llms-full"]);
    expect(manifest.exitCode, manifest.stderr).toBe(0);
    expect(manifest.stdout).toContain("# rea analyze\n");
    expect(cliCommandSession.processId()).toBe(worker);
    expect(await readFile(marker, "utf8")).toBe("loaded");
  },
);

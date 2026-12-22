import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  cliProcessEnvironment,
  cliTest,
  definedCliEnvironment,
} from "../../support/cli/cliFixture.js";
import {
  createCliSessionFrameReader,
  encodeCliSessionFrame,
} from "../../support/cli/cliCommandSessionFrames.mjs";

const sessionWorker = fileURLToPath(
  new URL("../../support/cli/cliCommandSessionWorker.mjs", import.meta.url),
);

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
    expect(cliCommandSession.processId()).toBe(worker);
    expect(await readFile(marker, "utf8")).toBe("loaded");
  },
);

cliTest("starts a session worker before loading the one-shot CLI", async () => {
  const home = await createTestTempDirectory("rea-session-one-shot-");
  const marker = join(home, "one-shot");
  const hook = `import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
registerHooks({ load(url, context, next) {
  if (url.endsWith("/dist/cli-runtime/cliOneShot.js")) writeFileSync(${JSON.stringify(marker)}, "loaded");
  return next(url, context);
} });`;
  const environment = definedCliEnvironment(
    cliProcessEnvironment(
      {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}`,
        REA_LOG_LEVEL: "silent",
      },
      undefined,
      home,
    ),
  );
  const child = spawn(process.execPath, [sessionWorker], {
    cwd: process.cwd(),
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const frames: unknown[] = [];
    const waiting: Array<(frame: unknown) => void> = [];
    const nextFrame = (): Promise<unknown> => {
      const frame = frames.shift();
      return frame === undefined
        ? new Promise((resolve) => waiting.push(resolve))
        : Promise.resolve(frame);
    };
    const reader = createCliSessionFrameReader((frame) => {
      const resolve = waiting.shift();
      if (resolve === undefined) frames.push(frame);
      else resolve(frame);
    });
    child.stdout.on("data", reader);
    expect(await nextFrame()).toEqual({ ready: true });
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    child.stdin.write(
      encodeCliSessionFrame({
        id: 1,
        arguments: ["--version"],
        cwd: home,
        env: environment,
      }),
    );
    expect(await nextFrame()).toMatchObject({ id: 1, exitCode: 0 });
    expect(await readFile(marker, "utf8")).toBe("loaded");
  } finally {
    child.kill();
    await once(child, "close");
  }
});

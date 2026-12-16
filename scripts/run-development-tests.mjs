import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  developmentTestPlan,
  parseDevelopmentTestRequest,
} from "./lib/development-tests.mjs";
import { projectForTest } from "./lib/test-projects.mjs";

let child;
let forceTimer;
let shutdownSignal;
let childOwnsTree = false;
const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
for (const signal of Object.keys(signalExitCodes))
  process.on(signal, () => {
    if (shutdownSignal !== undefined) return;
    shutdownSignal = signal;
    if (child !== undefined && child.exitCode === null) {
      child.kill(signal);
      if (!childOwnsTree) {
        forceTimer = setTimeout(() => child?.kill("SIGKILL"), 1_000);
        forceTimer.unref?.();
      }
    }
  });

try {
  const [mode, ...arguments_] = process.argv.slice(2);
  const request = parseDevelopmentTestRequest(mode, arguments_);
  const resolvedPaths = [];
  const repository = await realpath(".");
  for (const path of request.paths) {
    if (!(await stat(path)).isFile())
      throw new Error(`Test path is not a file: ${path}`);
    // Ownership follows the filesystem's canonical spelling. Execution keeps
    // the caller path so exact discovery still rejects excluded symlink aliases.
    const resolvedPath = relative(repository, await realpath(path))
      .split(sep)
      .join("/");
    if (
      request.mode !== "focused" &&
      projectForTest(resolvedPath).group !== "source"
    )
      throw new Error(`Use test:focused for built test projects: ${path}`);
    resolvedPaths.push(resolvedPath);
  }
  let baseCommit;
  if (request.mode === "changed") {
    const base = await run("git", ["merge-base", "HEAD", request.base], true);
    // Exit 1 means Git resolved both refs but found no common ancestor.
    if (base.code === 1) {
      const shallow = await run(
        "git",
        ["rev-parse", "--is-shallow-repository"],
        true,
      );
      if (shallow.code === 0 && shallow.output.trim() === "true")
        throw new Error(
          `No merge base found for HEAD and ${request.base} in this shallow checkout. Deepen the history for both refs (for example, with git fetch --unshallow), then retry.`,
        );
    }
    if (base.code !== 0)
      throw new Error(
        `Cannot resolve test base ${request.base}. Fetch origin/main or pass --base REVISION.\n${base.output.trim()}`,
      );
    baseCommit = base.output.trim();
  }
  const plan = developmentTestPlan(request, baseCommit, resolvedPaths);
  if (request.dryRun) {
    console.log(JSON.stringify({ ...request, baseCommit, ...plan }, null, 2));
  } else {
    console.error(
      request.mode === "focused"
        ? `Focused tests: ${request.paths.join(", ")}`
        : `Source-test feedback${baseCommit ? ` from merge base ${baseCommit}` : ""}; compiled boundaries and real providers need explicit verification.`,
    );
    if (plan.needsBuild || plan.artifactTasks.length > 0) {
      const dependencies = await run(process.execPath, [
        "scripts/check-dependency-install.mjs",
      ]);
      if (dependencies.code !== 0)
        throw new Error(
          "Test prerequisites require the locked dependency installation",
        );
      const prepared = await run(
        process.execPath,
        [
          "scripts/run-exclusive.mjs",
          "artifacts",
          process.execPath,
          resolve("scripts/run-turbo.mjs"),
          "run",
          ...new Set([
            ...(plan.needsBuild ? ["artifacts:skills"] : []),
            ...plan.artifactTasks,
          ]),
        ],
        false,
        "existing",
      );
      if (prepared.code !== 0) process.exitCode = prepared.code;
    }
    if (!process.exitCode && !shutdownSignal) {
      const tested = await run(
        process.execPath,
        [
          resolve(
            request.paths.length > 0
              ? "scripts/run-exact-tests.mjs"
              : "node_modules/vitest/vitest.mjs",
          ),
          ...plan.vitestArguments,
        ],
        false,
        "test",
      );
      process.exitCode = tested.code;
    }
  }
} catch (cause) {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
}
if (shutdownSignal) process.exitCode = signalExitCodes[shutdownSignal];

function run(executable, arguments_, capture = false, supervision) {
  if (shutdownSignal)
    return Promise.resolve({
      code: signalExitCodes[shutdownSignal],
      output: "",
    });
  // Source-only tests do not require the built Windows Job Object artifact.
  const wrap = supervision === "test" && process.platform !== "win32";
  childOwnsTree = supervision === "existing" || wrap;
  child = spawn(
    wrap ? process.execPath : executable,
    wrap
      ? [
          fileURLToPath(new URL("./run-exclusive.mjs", import.meta.url)),
          "--unlocked",
          executable,
          ...arguments_,
        ]
      : arguments_,
    { stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" },
  );
  let output = "";
  if (capture) {
    child.stdout.on("data", (data) => (output += data.toString()));
    child.stderr.on("data", (data) => (output += data.toString()));
  }
  return new Promise((resolveResult, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(forceTimer);
      resolveResult({ code: code ?? 1, output });
    });
  });
}

#!/usr/bin/env node

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compiledRuntimeExists,
  missingCompiledRuntimeMessage,
} from "./lib/cli-compiled-runtime.mjs";
import { prepareCliProcessEnvironment } from "./lib/cli-process-environment.mjs";
import { unsupportedRuntimeMessage } from "./lib/runtime-admission.mjs";

// Route production MCP before importing Incur. Incur owns registration helpers
// such as `mcp add`, while the MCP runtime serves the tool catalog over stdio
// or, with `--http`, over streamable HTTP.
const args = process.argv.slice(2);
const { default: packageJson } = await import("../package.json", {
  with: { type: "json" },
});
// Admit the runtime before the first compiled import. Compiled modules import
// Node APIs that absent releases only reject while linking, so an unsupported
// release previously surfaced as a module error from every command, including
// `--version` and `doctor`. `process.exit` is required here: setting exitCode
// would still reach the imports below.
const unsupportedRuntime = unsupportedRuntimeMessage(
  packageJson.engines?.node,
  process.versions.node,
);
if (unsupportedRuntime !== undefined) {
  process.stderr.write(`${unsupportedRuntime}\n`);
  process.exit(1);
}
prepareCliProcessEnvironment(
  process.env,
  process.platform,
  packageJson.version,
);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const builtinArgumentRuntime = "dist/cli-runtime/cliBuiltinArguments.js";
const builtinArguments = (await compiledRuntimeExists(packageRoot, [
  builtinArgumentRuntime,
]))
  ? await import("../dist/cli-runtime/cliBuiltinArguments.js")
  : undefined;
const entry = builtinArguments?.classifyCliEntrypoint(args, process.env);
/** How long an exiting command may wait for its remaining handles to close. */
const EXIT_DRAIN_GRACE_MS = 1_000;
/** Exit status of a writer terminated by SIGPIPE (128 + 13). */
const SIGPIPE_EXIT_STATUS = 141;
// Set once the reader of CLI output has closed the pipe.
let stdoutClosed = false;
let pendingStdoutWrite = Promise.resolve();
const runtimeFiles = [
  builtinArgumentRuntime,
  ...(entry?.kind === "mcp-stdio" || entry?.kind === "mcp-http"
    ? ["dist/mcp/main.js"]
    : entry?.kind === "mcp-doctor"
      ? ["dist/mcp/main.js", "dist/cli-runtime/mcpDoctor.js"]
      : [
          "dist/cli-runtime/cli.js",
          "dist/cli-runtime/cliOneShot.js",
          "dist/cli-runtime/cliResultOutput.js",
        ]),
];

if (!(await compiledRuntimeExists(packageRoot, runtimeFiles))) {
  process.stderr.write(missingCompiledRuntimeMessage(packageRoot));
  process.exitCode = 1;
} else if (entry?.kind === "mcp-stdio") {
  const idleFront = await import("./lib/mcp-idle-front.mjs");
  const idleRelease = idleFront.parseIdleReleaseMs(
    process.env[idleFront.IDLE_RELEASE_ENV],
  );
  if (idleRelease.warning !== undefined)
    process.stderr.write(`${idleRelease.warning}\n`);
  if (idleRelease.enabled) {
    // The front stays with the client; a backend copy of this launcher, with
    // the release delay removed, serves the requests that need the runtime.
    const backendEnv = { ...process.env };
    delete backendEnv[idleFront.IDLE_RELEASE_ENV];
    process.exitCode = await idleFront.runIdleFront({
      idleReleaseMs: idleRelease.milliseconds,
      backend: {
        command: process.execPath,
        args: [...process.execArgv, fileURLToPath(import.meta.url), ...args],
        env: backendEnv,
      },
      cacheDirectory: idleFront.defaultIdleCacheDirectory(process.env),
    });
  } else {
    const { runEntrypoint } = await import("../dist/mcp/main.js");
    await runEntrypoint();
  }
} else if (entry?.kind === "mcp-http") {
  const { runMcpHttpEntrypoint } = await import("../dist/mcp/main.js");
  await runMcpHttpEntrypoint(entry.command);
} else if (entry?.kind === "mcp-doctor") {
  guardClosedStdout();
  // Doctor runs outside the command dispatcher, so the launcher measures its
  // timing global, which the global argument reader has taken out.
  const { arguments: doctorCliArguments, timings: timingRequested } = entry;
  const started = performance.now();
  try {
    const { runProductionMcpDoctorCli } =
      await import("../dist/cli-runtime/mcpDoctor.js");
    const result = await runProductionMcpDoctorCli(doctorCliArguments, {
      dispatcherPath: fileURLToPath(import.meta.url),
      packageRoot,
      stdoutIsTerminal: process.stdout.isTTY === true,
    });
    writeStdout(result.output);
    process.exitCode = result.exitCode;
  } finally {
    if (timingRequested)
      process.stderr.write(
        `${JSON.stringify({ rea_timings: { version: 1, command_ms: Math.round(performance.now() - started) } })}\n`,
      );
  }
} else {
  const { runOneShotCli } = await import("../dist/cli-runtime/cliOneShot.js");
  guardClosedStdout();
  let dispatchFailure;
  let closeCliResources;
  // Incur can exit from the callback below before this function returns.
  // That callback owns the status, including a closed-pipe exit of 141.
  let exiting = false;
  try {
    await runOneShotCli(args, {
      environment: process.env,
      persistentUserConfig: true,
      runtime: {
        packageName: packageJson.name,
        packageVersion: packageJson.version,
        versions: process.versions,
        platform: process.platform,
        architecture: process.arch,
      },
      stdoutIsTerminal: process.stdout.isTTY === true,
      resultDestination: process.stdout,
      closedStdoutStatus: SIGPIPE_EXIT_STATUS,
      writeStdout,
      finishStdout: () => pendingStdoutWrite,
      writeStderr: (text) => {
        process.stderr.write(text);
      },
      stdoutClosed: () => stdoutClosed,
      exitCode: () =>
        typeof process.exitCode === "number" ? process.exitCode : 0,
      setExitCode: (code) => {
        process.exitCode = code;
      },
      ownCliResources: (close) => {
        closeCliResources = close;
      },
      exitRequested: () => exiting,
      // A command failure caused by the closed pipe keeps the pipe's status.
      // Worker shutdown is shared with the dispatch finally below. A failed
      // shutdown is reported here because this callback is what exits.
      exit: (code, finishOutput) => {
        // Registration and command presentation can request exit again after
        // a failed document write. The first request owns shutdown.
        if (exiting) return;
        exiting = true;
        void (async () => {
          let status = code;
          try {
            await closeCliResources();
          } catch (cleanup) {
            process.stderr.write(
              `Failed to close CLI resources: ${cleanupFailureText(cleanup)}\n`,
            );
            if (status === 0) status = 1;
          }
          try {
            await finishOutput();
          } catch (cause) {
            if (!stdoutClosed)
              process.stderr.write(`${cleanupFailureText(cause)}\n`);
            if (status === 0) status = 1;
          }
          // process.exit() shuts the platform down without tearing the
          // isolate down, so a V8 compile thread waiting for a collection can
          // deadlock that shutdown. Let the event loop drain instead, and force
          // the exit only when a handle outlives a short grace.
          process.exitCode = stdoutClosed ? SIGPIPE_EXIT_STATUS : status;
          setTimeout(
            () => process.exit(process.exitCode),
            EXIT_DRAIN_GRACE_MS,
          ).unref();
        })();
      },
    });
  } catch (cause) {
    if (isClosedReaderFailure(cause)) {
      stdoutClosed = true;
      process.exitCode = SIGPIPE_EXIT_STATUS;
    }
    dispatchFailure = cause;
  } finally {
    // Serve and output rendering can throw after a worker is parked. Stop it
    // on that path too, and keep the dispatch failure when both fail.
    try {
      await closeCliResources?.();
    } catch (cleanup) {
      // The exit callback reports this same shared failure and then exits.
      if (!exiting) {
        if (dispatchFailure === undefined) {
          // A handled command result already owns stdout and its exit status.
          process.stderr.write(
            `Failed to close CLI resources: ${cleanupFailureText(cleanup)}\n`,
          );
          if (process.exitCode === undefined || process.exitCode === 0)
            process.exitCode = 1;
        } else {
          dispatchFailure = new AggregateError(
            [dispatchFailure, cleanup],
            "CLI dispatch failed and the JavaScript analysis worker remained owned",
          );
        }
      }
    }
  }
  if (
    !exiting &&
    dispatchFailure !== undefined &&
    !(stdoutClosed && isClosedReaderFailure(dispatchFailure))
  )
    throw dispatchFailure;
}

/**
 * A reader that closes the pipe early, as `rea ... | head` does, has declined
 * the rest of the output. Stop writing without reporting a failure, and exit
 * with the status a SIGPIPE-terminated writer reports. MCP stdio keeps its own
 * client lifecycle.
 */
function cleanupFailureText(cleanup) {
  if (cleanup instanceof Error) return cleanup.stack ?? cleanup.message;
  return String(cleanup);
}

function guardClosedStdout() {
  process.stdout.on("error", (cause) => {
    if (isClosedReaderFailure(cause)) {
      stdoutClosed = true;
      process.exitCode = SIGPIPE_EXIT_STATUS;
      return;
    }
    // Other failures stay unhandled unless a pending JSON write reports them.
    if (process.stdout.listenerCount("error") === 1) throw cause;
  });
}

/**
 * A write failure that means the stdout reader has gone. A pipe reports EPIPE;
 * macOS can report ENOTCONN when the reader closes a socket-pair stdout.
 */
function isClosedReaderFailure(cause) {
  return cause?.code === "EPIPE" || cause?.code === "ENOTCONN";
}

function writeStdout(output) {
  if (stdoutClosed || output.length === 0) return;
  // Writable callbacks run in order. The last real write covers earlier ones.
  // guardClosedStdout owns stream errors and their process status.
  pendingStdoutWrite = new Promise((done) => {
    process.stdout.write(output, () => done());
  });
}

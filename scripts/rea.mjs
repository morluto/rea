#!/usr/bin/env node

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compiledRuntimeExists,
  missingCompiledRuntimeMessage,
} from "./lib/cli-compiled-runtime.mjs";
import { prepareCliProcessEnvironment } from "./lib/cli-process-environment.mjs";
import { unsupportedRuntimeMessage } from "./lib/runtime-admission.mjs";

const args = process.argv.slice(2);
const { default: packageJson } = await import("../package.json", {
  with: { type: "json" },
});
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
const EXIT_DRAIN_GRACE_MS = 1_000;
const SIGPIPE_EXIT_STATUS = 141;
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
} else if (
  args.length === 1 &&
  args[0] === "--version" &&
  process.env.COMPLETE === undefined &&
  process.env.REA_LOG_LEVEL === undefined &&
  (await compiledRuntimeExists(packageRoot, [
    "dist/generatedPackageMetadata.js",
  ]))
) {
  const { PACKAGE_METADATA } =
    await import("../dist/generatedPackageMetadata.js");
  guardClosedStdout();
  writeStdout(`${PACKAGE_METADATA.version}\n`);
  await pendingStdoutWrite;
} else if (entry?.kind === "mcp-stdio") {
  const idleDelay = process.env.REA_MCP_IDLE_RELEASE_MS;
  const idleSettings =
    idleDelay === undefined
      ? undefined
      : await import("./lib/mcp-idle-catalog.mjs");
  const idleRelease = idleSettings?.parseIdleReleaseMs(idleDelay);
  if (idleRelease?.warning !== undefined)
    process.stderr.write(`${idleRelease.warning}\n`);
  if (idleRelease?.enabled) {
    const backendEnv = { ...process.env };
    delete backendEnv[idleSettings.IDLE_RELEASE_ENV];
    const { runIdleFront } = await import("./lib/mcp-idle-front.mjs");
    process.exitCode = await runIdleFront({
      idleReleaseMs: idleRelease.milliseconds,
      backend: {
        command: process.execPath,
        args: [...process.execArgv, fileURLToPath(import.meta.url), ...args],
        env: backendEnv,
      },
      cacheDirectory: idleSettings.defaultIdleCacheDirectory(process.env),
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
      exit: (code, finishOutput) => {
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
    dispatchFailure =
      cause === undefined
        ? new Error("CLI dispatch failed without a rejection reason")
        : cause;
  } finally {
    try {
      await closeCliResources?.();
    } catch (cleanup) {
      if (!exiting) {
        if (dispatchFailure === undefined) {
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
    if (process.stdout.listenerCount("error") === 1) throw cause;
  });
}

function isClosedReaderFailure(cause) {
  return cause?.code === "EPIPE" || cause?.code === "ENOTCONN";
}

function writeStdout(output) {
  if (stdoutClosed || output.length === 0) return;
  pendingStdoutWrite = new Promise((done) => {
    process.stdout.write(output, () => done());
  });
}

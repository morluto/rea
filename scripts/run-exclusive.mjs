#!/usr/bin/env node

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args[0] === "--check-deps") {
  args.shift();
  const { checkDependencyInstall } =
    await import("./check-dependency-install.mjs");
  await checkDependencyInstall();
}
if (!process.exitCode) runExclusive(args);

function runExclusive(command) {
  const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
  let shutdownSignal;
  const supervisor = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      fileURLToPath(new URL("./run-exclusive-command.mjs", import.meta.url)),
      ...command,
    ],
    {
      detached: process.platform !== "win32",
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    },
  );

  for (const signal of Object.keys(signalExitCodes))
    process.on(signal, () => {
      if (shutdownSignal !== undefined) return;
      shutdownSignal = signal;
      if (supervisor.connected)
        supervisor.send(signal, (cause) => {
          if (cause !== null)
            console.error(`Could not forward cancellation: ${cause.message}`);
        });
    });

  supervisor.once("error", (cause) => {
    console.error(cause.message);
    process.exitCode = 1;
  });
  supervisor.once("close", (code) => {
    process.exitCode =
      shutdownSignal === undefined
        ? (code ?? 1)
        : signalExitCodes[shutdownSignal];
  });
}

import { onTestFinished } from "vitest";
import { spawn } from "@lydell/node-pty";
import { RizinDebugSessionManager } from "../../../src/rizin/RizinDebugSessionManager.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { ok } from "../../../src/domain/result.js";
import type { BoundedProviderExecutableLookup } from "../../../src/process/ProviderExecutable.js";

export const passthroughExecutableResolver: BoundedProviderExecutableLookup =
  async (command) => ok(command);

let ttyPathPromise: Promise<string> | undefined;

const ttyPathPattern =
  process.platform === "darwin" ? /\/dev\/ttys[0-9a-z]+/u : /\/dev\/pts\/\d+/u;

export const testInferiorTty = (): Promise<string> => {
  if (process.platform === "win32")
    return Promise.reject(
      new Error("A test inferior TTY requires a POSIX host."),
    );
  ttyPathPromise ??= new Promise<string>((resolve, reject) => {
    const terminal = spawn("sh", ["-c", "tty; exec sleep 600"], {
      name: "xterm",
      cols: 80,
      rows: 24,
      encoding: "utf8",
    });
    let output = "";
    const timer = setTimeout(
      () => reject(new Error("test TTY path timeout")),
      2_000,
    );
    let exited = false;
    const ended = new Promise<void>((resolveExit) =>
      terminal.onExit(() => {
        exited = true;
        resolveExit();
      }),
    );
    onTestFinished(async () => {
      clearTimeout(timer);
      ttyPathPromise = undefined;
      if (!exited) terminal.kill();
      await ended;
    });
    terminal.onData((chunk) => {
      output += chunk;
      const match = ttyPathPattern.exec(output);
      if (match !== null) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
  });
  return ttyPathPromise;
};

export const createRizinTestManager = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  options: ConstructorParameters<typeof RizinDebugSessionManager>[1] = {},
): RizinDebugSessionManager =>
  new RizinDebugSessionManager(
    { ...process.env, ...environment },
    {
      platform: "linux",
      spawnProcess: async (spawnOptions) => {
        const launched = await spawnOwnedProviderProcess(spawnOptions);
        return {
          ...launched,
          cleanup: async () =>
            launched.process.exitCode !== null ||
            launched.process.signalCode !== null
              ? { cleaned: true, signaled: false }
              : (launched.process.kill("SIGKILL"),
                { cleaned: true, signaled: true }),
        };
      },
      ...options,
    },
  );

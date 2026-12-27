import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
} from "../../../src/process/ProviderProcess.js";
import { OwnedDebuggerCleanupError } from "../../../src/process/ownedDebuggerCleanupError.js";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";

import type { GdbSessionManager } from "../../../src/gdb/GdbSessionManager.js";

export const FAKE_GDB_VERSION = "99.1.rea-fake";

export const fakeGdbVersionStream = `~"GNU gdb (REA fake) ${FAKE_GDB_VERSION}\\n"\n`;

export const answerFakeGdbStartup = (
  stdout: { write(text: string): unknown },
  token: string,
  command: string,
): boolean => {
  if (command !== "-gdb-version") return false;
  stdout.write(`${fakeGdbVersionStream}${token}^done\n`);
  return true;
};

export const fakeGdbStartupPreamble = String.raw`{
  const listen = process.stdin.on.bind(process.stdin);
  const listeners = [];
  let partial = "";
  let undelivered = "";
  const deliver = () => {
    if (undelivered.length === 0 || listeners.length === 0) return;
    const lines = undelivered;
    undelivered = "";
    for (const listener of listeners) listener(lines);
  };
  process.stdin.setEncoding("utf8");
  listen("data", (chunk) => {
    partial += chunk;
    const end = partial.lastIndexOf("\n") + 1;
    for (const line of partial.slice(0, end).split(/(?<=\n)/u)) {
      const query = /^(\d+)-gdb-version\n$/u.exec(line);
      if (query === null) undelivered += line;
      else process.stdout.write(${JSON.stringify(fakeGdbVersionStream)} + query[1] + "^done\n");
    }
    partial = partial.slice(end);
    deliver();
  });
  process.stdin.on = process.stdin.addListener = (event, listener) => {
    if (event !== "data") return listen(event, listener);
    listeners.push(listener);
    setImmediate(deliver);
    return process.stdin;
  };
}`;

export const FAKE_GDB_SESSION_REPLIES: Readonly<Record<string, string>> = {
  "-gdb-set auto-load off": "^done",
  "-list-thread-groups --recurse 1": "^done,groups=[]",
  "-gdb-exit": "^exit",
};

export const fakeGdbModeledReplies = (
  unmodeledPath: string,
  replies: Readonly<Record<string, string>> = FAKE_GDB_SESSION_REPLIES,
): string => String.raw`const modeledGdbReplies = new Map(Object.entries(${JSON.stringify(replies)}));
const answerModeled = (token, command) => {
  const reply = modeledGdbReplies.get(command);
  if (reply !== undefined) {
    process.stdout.write(token + reply + "\n");
    return true;
  }
  process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(unmodeledPath)}, command + "\n");
  process.stdout.write(token + '^error,msg="unmodeled request"\n');
  return false;
};`;

export const fakeGdbLineScript = (
  reply: string,
  setup = "",
): string => `#!${process.execPath}
${fakeGdbStartupPreamble}
const fs = process.getBuiltinModule("node:fs");
const answer = (token, text, written) =>
  process.stdout.write(token + text + "\\n", written);
process.stdout.write("(gdb)\\n");
${setup}
process.stdin.on("data", (lines) => {
  for (const line of lines.split("\\n")) {
    const request = /^(\\d+)(.*)$/u.exec(line);
    if (request === null) continue;
    const [, token, command] = request;
    ${reply}
  }
});
`;

export const expectNoUnmodeledGdbCommands = async (
  unmodeledPath: string,
): Promise<void> => {
  const received = await readFile(unmodeledPath, "utf8").catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return "";
      throw cause;
    },
  );
  expect(received, "commands the fake GDB does not model").toBe("");
};

type GdbSessionStart = Awaited<ReturnType<GdbSessionManager["start"]>>;
type StartedGdbSession = Extract<GdbSessionStart, { readonly ok: true }>;

export const expectGdbSessionStarted = async (
  manager: GdbSessionManager,
  ...arguments_: Parameters<GdbSessionManager["start"]>
): Promise<StartedGdbSession> => {
  const started = await manager.start(...arguments_);
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.error.message);
  return started;
};

export const createGdbFixtureOwner = (
  controls: {
    readonly stopOwnedProcess?: (
      supervisor: ProviderProcessSupervisor,
    ) => ReturnType<ProviderProcessSupervisor["stop"]>;
  } = {},
) => {
  const processes = new Set<ProviderProcessSupervisor>();
  const spawnProcess: typeof spawnOwnedProviderProcess = async (options) => {
    const launched = await spawnOwnedProviderProcess(options);
    processes.add(
      new ProviderProcessSupervisor(
        { ...launched, ownsProcessLifetime: true },
        { captureStdout: false, maxDiagnosticBytes: 0 },
      ),
    );
    return launched;
  };
  const cleanup = async (
    managers: Array<{ closeAll(): Promise<void> }>,
    removeFiles: () => Promise<void>,
  ): Promise<void> => {
    const outcomes = await Promise.allSettled(
      managers.map((manager) => manager.closeAll()),
    );
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" &&
      !(outcome.reason instanceof OwnedDebuggerCleanupError)
        ? [outcome.reason as unknown]
        : [],
    );
    for (const supervisor of processes) {
      try {
        const result =
          controls.stopOwnedProcess === undefined
            ? await supervisor.stop()
            : await controls.stopOwnedProcess(supervisor);
        if (result.status === "incomplete")
          throw new Error(`Fake GDB cleanup incomplete: ${result.reason}`);
        if (supervisor.observedExit() === undefined)
          throw new Error("Fake GDB cleanup did not observe child exit");
        processes.delete(supervisor);
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "Fake GDB fixture cleanup failed");
    managers.length = 0;
    await removeFiles();
  };
  const ownedProcesses = (): readonly ProviderProcessSupervisor[] => [
    ...processes,
  ];
  return { spawnProcess, cleanup, ownedProcesses };
};

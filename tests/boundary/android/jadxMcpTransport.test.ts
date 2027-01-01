import { EventEmitter, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
  serializeMessage,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { OwnedMcpStdioTransport } from "../../../src/process/OwnedMcpStdioTransport.js";
import type { ProviderProcessHandle } from "../../../src/process/ProviderProcess.js";
import {
  JadxMcpTransport,
  type JadxLauncher,
} from "../../../src/android/JadxMcpTransport.js";

class FixtureProcess extends EventEmitter implements ProviderProcessHandle {
  readonly pid = 1;
  readonly stdout = new PassThrough();
  constructor(readonly stdin: Writable = new PassThrough()) {
    super();
  }
  readonly stderr = new PassThrough();
  readonly exitCode = null;
  readonly signalCode = null;

  kill(): boolean {
    return true;
  }
}

const fixtureLauncher =
  (process: FixtureProcess): JadxLauncher =>
  async ({ runId }) => {
    const exit = () => {
      process.emit("exit", 0, null);
      process.emit("close", 0, null);
    };
    process.stdin.once("finish", exit);
    process.once("exit", () => process.stdin.off("finish", exit));
    return {
      process,
      ownership: {
        runId,
        leaderPid: process.pid,
        processGroupId: process.pid,
        expectedParentPid: process.pid,
      },
      cleanup: async () => {
        process.stdout.end();
        process.stderr.end();
        process.stdin.end();
        return { cleaned: true, signaled: false };
      },
    };
  };

it("lets JADX exit on stdin EOF before verifying process cleanup", async () => {
  const process = new FixtureProcess();
  let exited = false;
  process.stdin.once("finish", () => {
    exited = true;
    process.emit("exit", 0, null);
    process.emit("close", 0, null);
  });
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    async ({ runId }) => ({
      process,
      ownership: { runId, leaderPid: 1, processGroupId: 1 },
      cleanup: async () =>
        exited
          ? { cleaned: true, signaled: false }
          : { cleaned: false, reason: "group signals denied" },
    }),
  );
  await transport.start();
  await transport.close();
  expect(exited).toBe(true);
});

it.each(["before EOF", "after EOF", "no interruption"] as const)(
  "verifies a slow exit once with interruption %s",
  async (phase) => {
    const child = new FixtureProcess();
    const eof = once(child.stdin, "finish");
    let attempts = 0;
    const transport = new JadxMcpTransport(
      { command: "fixture", arguments: [] },
      async ({ runId }) => ({
        process: child,
        ownership: { runId, leaderPid: child.pid, processGroupId: child.pid },
        cleanup: async () => {
          attempts += 1;
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
          return { cleaned: true, signaled: true };
        },
      }),
    );
    await transport.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reason = new Error("cancelled");
      const closing =
        phase === "before EOF"
          ? transport.interrupt(reason)
          : transport.close();
      await eof;
      if (phase === "after EOF")
        expect(transport.interrupt(reason)).toBe(closing);
      await vi.advanceTimersByTimeAsync(0);
      const initial = attempts;
      await vi.runAllTimersAsync();
      await closing;
      expect(initial).toBe(phase === "no interruption" ? 0 : 1);
      expect(attempts).toBe(1);
      if (phase !== "no interruption")
        expect(transport.observedFailure()).toEqual({
          kind: "interrupted",
          reason,
        });
    } finally {
      vi.useRealTimers();
    }
  },
);

it("joins pending input errors before detaching the owned protocol stream", async () => {
  let completeWrite: ((cause: Error) => void) | undefined;
  const failure = new Error("owned pipe closed during cancellation");
  const process = new FixtureProcess(
    new Writable({
      write: (_chunk, _encoding, callback) => {
        completeWrite = callback;
      },
    }),
  );
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    async ({ runId }) => ({
      process,
      ownership: { runId, leaderPid: 1, processGroupId: 1 },
      cleanup: async () => {
        completeWrite?.(failure);
        process.emit("exit", 1, null);
        process.emit("close", 1, null);
        process.stdout.end();
        process.stderr.end();
        return { cleaned: true, signaled: true };
      },
    }),
  );
  const errors: Error[] = [];
  transport.onerror = (cause) => errors.push(cause);
  await transport.start();
  const pending = transport
    .send({ jsonrpc: "2.0", id: 1, method: "probe" })
    .then(
      () => undefined,
      (cause: unknown) => cause,
    );
  expect(completeWrite).toBeTypeOf("function");
  await transport.close();
  expect(await pending).toBe(failure);
  expect(errors).toEqual([failure]);
  expect(process.stdin.closed).toBe(true);
  await transport.close();
});

it("decodes split UTF-8 and newline bytes, then routes multiple complete frames", async () => {
  const process = new FixtureProcess();
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    fixtureLauncher(process),
  );
  const received: JSONRPCMessage[] = [];
  transport.onmessage = (message) => received.push(message);

  await transport.start();
  const first = {
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{ type: "text", text: "snow 雪 🦊 and literal �" }],
    },
  } satisfies JSONRPCMessage;
  const second = {
    jsonrpc: "2.0",
    id: 2,
    result: { content: [{ type: "text", text: "second" }] },
  } satisfies JSONRPCMessage;
  const third = {
    jsonrpc: "2.0",
    id: 3,
    result: { content: [{ type: "text", text: "third" }] },
  } satisfies JSONRPCMessage;
  for (const byte of Buffer.from(serializeMessage(first)))
    process.stdout.write(Buffer.from([byte]));
  process.stdout.write(
    Buffer.from(serializeMessage(second) + serializeMessage(third)),
  );

  expect(received).toEqual([first, second, third]);
  await transport.close();
});

it.each(["complete", "output limit"] as const)(
  "bounds shutdown diagnostics after %s while counting all bytes",
  async (reason) => {
    const child = new FixtureProcess();
    const before = reason === "complete" ? "ok" : "too long";
    const bounded = 64 * 1024;
    const extra = bounded + 31;
    child.stdin.once("finish", () => {
      child.stderr.write(Buffer.alloc(extra, "z"));
    });
    const transport = new OwnedMcpStdioTransport(
      { command: "fixture", arguments: [] },
      {
        provider: "fixture",
        label: "Fixture",
        maxFrameBytes: 1024,
        maxOperationBytes: 4,
        gracefulInputCloseMs: 2_000,
      },
      fixtureLauncher(child),
    );
    await transport.start();
    child.stderr.write(before);
    await transport.close();
    if (reason === "output limit")
      expect(transport.observedFailure()).toMatchObject({
        kind: "output_limit",
        scope: "operation",
      });
    else expect(transport.observedFailure()).toBeUndefined();
    const diagnostics = transport.diagnostics();
    expect(diagnostics?.stderr.length).toBe(before.length + bounded);
    expect(diagnostics?.stderr.startsWith(before)).toBe(true);
    expect(diagnostics).toMatchObject({
      stderr_bytes: before.length + extra,
      truncated: true,
    });
  },
);

it("delivers buffered protocol output before reporting process close", async () => {
  const process = new FixtureProcess();
  const transport = new OwnedMcpStdioTransport(
    { command: "fixture", arguments: [] },
    {
      provider: "fixture",
      label: "Fixture",
      maxFrameBytes: 1024,
      maxOperationBytes: 4096,
    },
    fixtureLauncher(process),
  );
  const events: string[] = [];
  transport.onmessage = () => events.push("message");
  transport.onclose = () => events.push("close");
  await transport.start();
  process.emit("exit", 0, null);
  expect(transport.observedFailure()).toEqual({ kind: "exit" });
  expect(events).toEqual([]);
  process.stdout.write(serializeMessage({ jsonrpc: "2.0", id: 1, result: {} }));
  process.emit("close", 0, null);
  expect(events).toEqual(["message", "close"]);
  await transport.close();
});

it("reports JADX exit even when a descendant holds the protocol pipes", async () => {
  const process = new FixtureProcess();
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    fixtureLauncher(process),
  );
  let closed = false;
  transport.onclose = () => {
    closed = true;
  };
  await transport.start();
  process.emit("exit", 0, null);
  expect(closed).toBe(true);
  await transport.close();
});

it.each([
  ["invalid UTF-8 byte", Buffer.from([0xff])],
  ["truncated UTF-8 sequence", Buffer.from([0xe2, 0x82])],
])("rejects %s in a complete JSON-RPC frame", async (_label, invalid) => {
  const process = new FixtureProcess();
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    fixtureLauncher(process),
  );
  const received: JSONRPCMessage[] = [];
  const errors: Error[] = [];
  transport.onmessage = (message) => received.push(message);
  transport.onerror = (cause) => errors.push(cause);

  await transport.start();
  process.stdout.write(
    Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"text":"'),
      invalid,
      Buffer.from('"}}\n'),
    ]),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  await transport.close();

  expect(received).toEqual([]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toMatch(/encoded data was not valid/i);
});

it("accepts a complete JSON-RPC frame at the 8 MiB boundary", async () => {
  const process = new FixtureProcess();
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    fixtureLauncher(process),
  );
  const received: JSONRPCMessage[] = [];
  transport.onmessage = (message) => received.push(message);
  const response = {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: "" }] },
  } satisfies JSONRPCMessage;
  const emptyFrameBytes = Buffer.byteLength(serializeMessage(response)) - 1;
  const maxFrameResponse = {
    ...response,
    result: {
      content: [
        { type: "text", text: "x".repeat(8 * 1024 * 1024 - emptyFrameBytes) },
      ],
    },
  } satisfies JSONRPCMessage;
  const frame = Buffer.from(serializeMessage(maxFrameResponse));

  expect(frame.at(-1)).toBe(10);
  expect(frame.length - 1).toBe(8 * 1024 * 1024);
  await transport.start();
  process.stdout.write(frame);

  expect(received).toEqual([maxFrameResponse]);
  await transport.close();
});

it("retries an incomplete owned stop while joining concurrent close callers", async () => {
  const process = new FixtureProcess();
  let cleanupFails = true;
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    async ({ runId }) => ({
      process,
      ownership: {
        runId,
        leaderPid: process.pid,
        processGroupId: process.pid,
        expectedParentPid: process.pid,
      },
      cleanup: async () => {
        if (cleanupFails)
          return {
            cleaned: false,
            reason: "ownership verification unavailable",
          };
        process.emit("exit", 0, null);
        process.emit("close", 0, null);
        return { cleaned: true, signaled: false };
      },
    }),
  );
  await transport.start();
  const firstClose = transport.close();
  expect(transport.close()).toBe(firstClose);
  const failure: unknown = await firstClose.catch((cause: unknown) => cause);
  if (!(failure instanceof ProviderCleanupError)) throw failure;
  expect(failure.cleanupIncomplete).toBe(true);
  expect(failure.cleanupResources).toEqual([transport.runId]);
  expect(failure.diagnostics).toMatchObject({
    reason: "ownership verification unavailable",
  });
  const unrelated = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    fixtureLauncher(new FixtureProcess()),
  );
  await unrelated.start();
  await unrelated.close();
  expect(failure.cleanupIncomplete).toBe(true);
  cleanupFails = false;
  await transport.close();
  expect(failure.cleanupIncomplete).toBe(false);
  expect(failure.cleanupResources).toEqual([]);
  expect(failure.diagnostics).toMatchObject({
    reason: "ownership verification unavailable",
  });
  await transport.close();
});

it("joins late acquisition before releasing the protocol process", async () => {
  const process = new FixtureProcess();
  let deliver:
    | ((launch: Awaited<ReturnType<JadxLauncher>>) => void)
    | undefined;
  let acquired = false;
  let cleaned = false;
  const transport = new JadxMcpTransport(
    { command: "fixture", arguments: [] },
    async ({ runId }) =>
      new Promise((resolve) => {
        acquired = true;
        deliver = resolve;
        void runId;
      }),
  );
  const startup = transport.start();
  expect(acquired).toBe(true);
  let finished = false;
  const closing = transport.close().then(() => {
    finished = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(finished).toBe(false);
  deliver?.({
    process,
    ownership: { runId: transport.runId, leaderPid: 1, processGroupId: 1 },
    cleanup: async () => {
      cleaned = true;
      process.emit("exit", 0, null);
      process.emit("close", 0, null);
      process.stdout.end();
      process.stderr.end();
      process.stdin.end();
      return { cleaned: true, signaled: false };
    },
  });
  await expect(startup).rejects.toThrow("closed during startup");
  await closing;
  expect(cleaned).toBe(true);
});

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";

import { settledCause } from "../../tests/support/lifecycleHarness.js";
import { failedInspectionDescriptor } from "../../tests/fixtures/processInspectionCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { DarwinProcessOwnershipInspectionError } from "./DarwinProcessRunTokenReader.js";
import { ProcessOwnershipIdentityBatchFailure } from "./ProcessInspectionCancellation.js";
import {
  OwnedMcpStdioTransport,
  type OwnedMcpLauncher,
} from "./OwnedMcpStdioTransport.js";

const transport = (launcher: OwnedMcpLauncher) =>
  new OwnedMcpStdioTransport(
    { command: "/fixture/server", arguments: [] },
    { provider: "fixture", label: "Fixture MCP", maxFrameBytes: 1024 },
    launcher,
  );

it("releases independent preparation owners and reports only those still retained", async () => {
  const pending = await failedInspectionDescriptor();
  const releasable = await failedInspectionDescriptor();
  releasable.allow();
  let closeFails = true;
  let closes = 0;
  const preparation = new DarwinProcessOwnershipInspectionError(
    "ownership-helper preparation was cancelled",
    {
      cleanupOwner: {
        close: async () => {
          closes += 1;
          if (closeFails) throw new Error("helper directory still in use");
        },
      },
    },
  );
  const launchFailure = new ProcessOwnershipIdentityBatchFailure(
    [preparation, pending.failure, releasable.failure].map(
      (cause, requestIndex) => ({
        pid: requestIndex + 1,
        requestIndex,
        cause,
      }),
    ),
    new Map(),
  );
  const owned = transport(async () => {
    throw launchFailure;
  });
  await expect(owned.start()).rejects.toBe(launchFailure);

  const failure = await settledCause(owned.close());
  expect(releasable.handle.fd).toBe(-1);
  if (!(failure instanceof ProviderCleanupError)) throw failure;
  expect(failure.cleanupIncomplete).toBe(true);
  expect(failure.cause).toBe(launchFailure);
  expect(failure.cleanupResources).toEqual([
    "process ownership inspection",
    pending.path,
  ]);
  expect(failure.diagnostics?.reason).toContain(
    "helper directory still in use",
  );
  expect(failure.diagnostics?.reason).toContain(
    "controlled inspection descriptor close failure",
  );

  closeFails = false;
  await expect(owned.close()).rejects.toMatchObject({
    cleanupResources: [pending.path],
  });
  expect(failure.cleanupResources).toEqual([pending.path]);

  pending.allow();
  await expect(owned.close()).resolves.toBeUndefined();
  expect(pending.handle.fd).toBe(-1);
  expect(failure.cleanupIncomplete).toBe(false);
  expect(closes).toBe(2);
  expect(releasable.closes()).toBe(2);
});

it("reports a failed launch's preparation cleanup failure that names no owner", async () => {
  const preparation = new DarwinProcessOwnershipInspectionError(
    "ownership-helper preparation failed",
    {
      cleanupFailure: new ProviderCleanupError("fixture", ["helper root"], {
        reason: "unremovable",
      }),
    },
  );
  const owned = transport(async () => {
    throw preparation;
  });
  await expect(owned.start()).rejects.toBe(preparation);
  await expect(owned.close()).rejects.toBeInstanceOf(ProviderCleanupError);
  await expect(owned.close()).rejects.toMatchObject({
    cause: preparation,
    cleanupIncomplete: true,
    cleanupResources: ["process ownership inspection"],
  });
});

it("closes cleanly after a launch failure that transferred no cleanup", async () => {
  const owned = transport(async () => {
    throw new Error("command not found");
  });
  expect(owned.pid).toBeNull();
  await expect(owned.start()).rejects.toThrow("command not found");
  expect(owned.pid).toBeNull();
  await expect(owned.close()).resolves.toBeUndefined();
});

const protocolChild = (exitCode: number | null = null) => {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    pid: 99999,
    exitCode,
    signalCode: null,
    kill: () => true,
  });
  const exit = () => {
    child.exitCode = 0;
    child.emit("exit", 0, null);
  };
  const close = () => {
    stdout.end();
    child.stderr.end();
    child.emit("close", 0, null);
  };
  const launch: OwnedMcpLauncher = async ({ runId }) => ({
    process: child,
    ownership: { runId, leaderPid: child.pid, processGroupId: child.pid },
    cleanup: async () => ({ cleaned: true, signaled: false }),
  });
  return { child, exit, close, launch };
};

it("keeps cleanup but rejects protocol access when the child lacks stdout", async () => {
  const { child, exit, close, launch } = protocolChild();
  let cleaned = false;
  const owned = transport(async (options) => {
    const spawned = await launch(options);
    return {
      ...spawned,
      process: Object.assign(child, { stdout: null }),
      cleanup: async () => {
        cleaned = true;
        return { cleaned: true, signaled: false };
      },
    };
  });
  try {
    await expect(owned.start()).rejects.toThrow("protocol stdin/stdout");
    expect(owned.pid).toBeNull();
    await expect(
      owned.send({ jsonrpc: "2.0", id: 1, method: "ping" }),
    ).rejects.toThrow("not writable");
  } finally {
    exit();
    close();
    await owned.close();
  }
  expect(cleaned).toBe(true);
});

it("stops delivery mid-chunk and notifies once across cleanup retries", async () => {
  const { child, exit, close, launch } = protocolChild();
  let cleanupFails = true;
  const owned = new OwnedMcpStdioTransport(
    { command: "/fixture/server", arguments: [] },
    {
      provider: "fixture",
      label: "Fixture MCP",
      maxFrameBytes: 4096,
      gracefulInputCloseMs: 5,
    },
    async (options) => ({
      ...(await launch(options)),
      cleanup: async () => {
        if (cleanupFails)
          return { cleaned: false as const, reason: "still alive" };
        exit();
        close();
        return { cleaned: true, signaled: false };
      },
    }),
  );
  await owned.start();
  expect(owned.pid).toBe(99999);
  let closeNotifications = 0;
  const seenIds: unknown[] = [];
  owned.onclose = () => {
    closeNotifications += 1;
  };
  owned.onmessage = (message) => {
    seenIds.push("id" in message ? message.id : undefined);
    void owned.close();
  };
  const frame1 = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} });
  const frame2 = JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} });
  child.stdout.push(`${frame1}\n${frame2}\n`);
  await expect(owned.close()).rejects.toBeInstanceOf(ProviderCleanupError);
  expect(owned.pid).toBeNull();
  expect(seenIds).toEqual([1]);
  expect(closeNotifications).toBe(1);

  cleanupFails = false;
  await expect(owned.close()).resolves.toBeUndefined();
  expect(closeNotifications).toBe(1);
});

it.each([
  { notifyOnExit: undefined, notifiedBy: "close" },
  { notifyOnExit: true, notifiedBy: "exit" },
] as const)(
  "notifies onclose once when the server $notifiedBy happens before close",
  async ({ notifyOnExit }) => {
    const { exit, close, launch } = protocolChild();
    const owned = new OwnedMcpStdioTransport(
      { command: "/fixture/server", arguments: [] },
      {
        provider: "fixture",
        label: "Fixture MCP",
        maxFrameBytes: 4096,
        ...(notifyOnExit === undefined ? {} : { notifyOnExit }),
      },
      launch,
    );
    await owned.start();
    let closeNotifications = 0;
    owned.onclose = () => {
      closeNotifications += 1;
    };
    expect(owned.pid).toBe(99999);
    exit();
    expect(owned.pid).toBeNull();
    expect(closeNotifications).toBe(notifyOnExit ? 1 : 0);
    close();
    expect(closeNotifications).toBe(1);
    expect(owned.observedFailure()).toEqual({ kind: "exit" });
    await expect(owned.close()).resolves.toBeUndefined();
    expect(closeNotifications).toBe(1);
  },
);

it("settles backpressured sends on exit before stdin drains and rejects later sends", async () => {
  const {
    child: { stdin },
    exit,
    close,
    launch,
  } = protocolChild();
  const owned = transport(launch);
  await owned.start();
  const ping = { jsonrpc: "2.0" as const, id: 1, method: "ping" };
  try {
    await owned.send(ping);
    stdin.cork();
    const pending = Promise.allSettled([
      owned.send(ping),
      owned.send({ ...ping, id: 2 }),
    ]);
    exit();
    const result = await Promise.race([
      pending,
      new Promise((resolve) => setImmediate(() => resolve("still pending"))),
    ]);
    expect(result).toMatchObject([
      { status: "rejected" },
      { status: "rejected" },
    ]);
    stdin.uncork();
    await expect(owned.send(ping)).rejects.toThrow("not writable");
    expect(owned.observedFailure()).toEqual({ kind: "exit" });
  } finally {
    stdin.uncork();
    close();
    await owned.close();
  }
});

it("keeps the PID unavailable when launch completes after close begins", async () => {
  const { exit, close, launch } = protocolChild();
  const owned = transport(launch);
  const starting = owned.start();
  const stopping = owned.close();
  try {
    await expect(starting).rejects.toThrow("closed during startup");
    expect(owned.pid).toBeNull();
  } finally {
    exit();
    close();
    await stopping;
  }
});

it("ends writes and retains the final stderr marker on close without exit", async () => {
  const marker = '{"status":"error"}\n';
  const { child, close, launch } = protocolChild();
  const owned = new OwnedMcpStdioTransport(
    { command: "/fixture/server", arguments: [] },
    {
      provider: "fixture",
      label: "Fixture MCP",
      maxFrameBytes: 4096,
      maxDiagnosticBytes: { stdout: 0, stderr: Buffer.byteLength(marker) },
      diagnosticRetention: "tail",
    },
    launch,
  );
  const output = "x".repeat(128) + "\n" + marker;
  await owned.start();
  child.stderr.push(output);
  await new Promise((resolve) => setImmediate(resolve));
  close();
  try {
    expect(owned.pid).toBeNull();
    await expect(
      owned.send({ jsonrpc: "2.0", id: 1, method: "ping" }),
    ).rejects.toThrow("not writable");
  } finally {
    await owned.close();
  }
  expect(owned.diagnostics()).toMatchObject({
    stderr: marker,
    stderr_bytes: Buffer.byteLength(output),
    truncated: true,
  });
});

it("rejects sends when the owned child exited before transport adoption", async () => {
  const { close, launch } = protocolChild(0);
  const owned = transport(launch);
  try {
    await owned.start();
    expect(owned.pid).toBeNull();
    await expect(
      owned.send({ jsonrpc: "2.0", id: 1, method: "ping" }),
    ).rejects.toThrow("not writable");
    expect(owned.observedFailure()).toEqual({ kind: "exit" });
  } finally {
    close();
    await owned.close();
  }
});

it("keeps the last stderr bytes when verifier diagnostics exceed the allowance", async () => {
  const { child, exit, close, launch } = protocolChild();
  const owned = new OwnedMcpStdioTransport(
    { command: "/fixture/server", arguments: [] },
    {
      provider: "fixture",
      label: "Fixture MCP",
      maxFrameBytes: 4096,
      maxDiagnosticBytes: { stdout: 0, stderr: 8 },
      diagnosticRetention: "tail",
    },
    launch,
  );
  await owned.start();
  child.stderr.push("0123456789abcdef");
  await new Promise((resolve) => setImmediate(resolve));
  expect(owned.diagnostics()?.stderr).toBe("89abcdef");
  exit();
  close();
  await owned.close();
});

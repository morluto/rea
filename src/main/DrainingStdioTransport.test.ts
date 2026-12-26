import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { DrainingStdioTransport } from "./DrainingStdioTransport.js";
import { z } from "zod";
import { EvidenceMcpServer } from "../server/EvidenceMcpServer.js";
import { currentMcpToolRequest } from "../server/McpToolRequest.js";
import { createToolResultDelivery } from "../server/toolResult.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import { ok } from "../domain/result.js";
import { createDeferred } from "../../tests/fixtures/binarySession.js";

const collectStdout = (stream: PassThrough): JSONRPCMessage[] => {
  const messages: JSONRPCMessage[] = [];
  let buffer = "";
  stream.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) messages.push(JSON.parse(line) as JSONRPCMessage);
      nl = buffer.indexOf("\n");
    }
  });
  return messages;
};

describe("DrainingStdioTransport", () => {
  it("drains in-flight requests on stdin EOF until send() completes", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectStdout(stdout);
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 5_000,
    });
    const received: JSONRPCMessage[] = [];
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = () => {
        closed = true;
        resolve();
      };
    });
    transport.onmessage = (msg) => {
      received.push(msg);
    };
    await transport.start();

    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }) +
        "\n",
    );
    stdin.end();

    await new Promise((r) => setTimeout(r, 40));
    expect(received).toHaveLength(2);
    expect(closed).toBe(false);

    await transport.send({ jsonrpc: "2.0", id: 1, result: { ok: 1 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);

    await transport.send({ jsonrpc: "2.0", id: 2, result: { ok: 2 } });
    await closedPromise;
    expect(closed).toBe(true);
    expect(sent.map((m) => ("id" in m ? m.id : undefined))).toEqual([1, 2]);
  });

  it("closes promptly on empty stdin EOF with no pending requests", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 5_000,
    });
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    await transport.start();
    stdin.end();
    await closedPromise;
    expect(stdin.isPaused()).toBe(true);
  });

  it("settles drain when a pending request is cancelled before EOF", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 5_000,
    });
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    await transport.start();
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 7 },
        }) +
        "\n",
    );
    stdin.end();
    await closedPromise;
  });

  it("enforces drainTimeoutMs when a pending request never replies", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 60,
    });
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    await transport.start();
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call" }) + "\n",
    );
    stdin.end();
    await closedPromise;
    expect(stdin.isPaused()).toBe(true);
  });

  it("aborts immediately on explicit close() and pauses stdin", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 30_000,
    });
    let closed = false;
    transport.onclose = () => {
      closed = true;
    };
    await transport.start();
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call" }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 20));
    await transport.close();
    expect(closed).toBe(true);
    expect(stdin.isPaused()).toBe(true);
  });

  it("keeps draining when duplicate request IDs share the same id", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 5_000,
    });
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = () => {
        closed = true;
        resolve();
      };
    });
    await transport.start();
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call" }) +
        "\n",
    );
    stdin.end();
    await new Promise((r) => setTimeout(r, 30));
    await transport.send({
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32600, message: "duplicate" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    await transport.send({ jsonrpc: "2.0", id: 5, result: { ok: true } });
    await closedPromise;
    expect(closed).toBe(true);
  });

  it("tracks falsy request id 0 and ignores incoming responses", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectStdout(stdout);
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 5_000,
    });
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = () => {
        closed = true;
        resolve();
      };
    });
    await transport.start();
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 99, result: { roots: [] } }) +
        "\n",
    );
    stdin.end();
    await new Promise((r) => setTimeout(r, 30));
    expect(closed).toBe(false);
    await transport.send({ jsonrpc: "2.0", id: 0, result: { ok: true } });
    await closedPromise;
    expect(closed).toBe(true);
    expect(sent.map((m) => ("id" in m ? m.id : undefined))).toEqual([0]);
  });

  it("invokes onDrainTimeout with remaining request count on timeout", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let timedOutCount = 0;
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 50,
      onDrainTimeout: (remaining) => {
        timedOutCount = remaining;
      },
    });
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    await transport.start();
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }) +
        "\n",
    );
    stdin.end();
    await closedPromise;
    expect(timedOutCount).toBe(2);
  });

  it("waits for an in-flight backpressured send() even if cancelled before EOF", async () => {
    const stdin = new PassThrough();
    const written: string[] = [];
    let releaseWrite: (() => void) | undefined;
    const stdout = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        written.push(chunk.toString("utf8"));
        releaseWrite = () => callback();
      },
    });
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 5_000,
    });
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => {
      transport.onclose = () => {
        closed = true;
        resolve();
      };
    });
    await transport.start();

    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call" }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 20));

    const sendPromise = transport.send({
      jsonrpc: "2.0",
      id: 11,
      result: { payload: "x".repeat(32) },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(releaseWrite).toBeDefined();

    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 11 },
      }) + "\n",
    );
    stdin.end();
    await new Promise((r) => setTimeout(r, 40));
    expect(closed).toBe(false);

    releaseWrite?.();
    await sendPromise;
    await closedPromise;
    expect(closed).toBe(true);
    expect(written.join("")).toContain('"id":11');
  });
});

it.each(["response", "notification"] as const)(
  "settles a blocked %s write when EOF drain times out",
  async (kind) => {
    const stdin = new PassThrough();
    let finishWrite: ((error?: Error | null) => void) | undefined;
    const stdout = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        finishWrite = callback;
      },
    });
    const timedOut = vi.fn();
    const transport = new DrainingStdioTransport(stdin, stdout, {
      drainTimeoutMs: 20,
      onDrainTimeout: timedOut,
    });
    const closed = new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    await transport.start();
    if (kind === "response") {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n');
    }
    const sending = transport.send(
      kind === "response"
        ? { jsonrpc: "2.0", id: 1, result: {} }
        : { jsonrpc: "2.0", method: "notifications/message" },
    );
    let outcome: unknown = "pending";
    void sending.then(
      () => {
        outcome = "sent";
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    stdin.end();
    try {
      await closed;
      await Promise.resolve();
      expect(outcome).toBeInstanceOf(Error);
      expect(timedOut).toHaveBeenCalledOnce();
      expect(stdout.destroyed).toBe(false);
    } finally {
      finishWrite?.();
      await sending.catch(() => undefined);
      await transport.close();
    }
  },
);

it("rejects a held write on explicit close and absorbs its late error", async () => {
  const stdin = new PassThrough();
  let finishWrite: ((error?: Error | null) => void) | undefined;
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      finishWrite = callback;
    },
  });
  const transport = new DrainingStdioTransport(stdin, stdout);
  await transport.start();
  let outcome: unknown = "pending";
  const sending = transport
    .send({ jsonrpc: "2.0", method: "notifications/message" })
    .then(
      () => {
        outcome = "sent";
      },
      (error: unknown) => {
        outcome = error;
      },
    );
  await transport.close();
  await Promise.resolve();
  try {
    expect(outcome).toBeInstanceOf(Error);
    expect(stdout.destroyed).toBe(false);
  } finally {
    finishWrite?.(new Error("late write failure"));
    await sending;
  }
});

it.each(["throw", "callback"] as const)(
  "reports a %s write failure before closing",
  async (mode) => {
    const failure = new Error("output failed");
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        callback(failure);
      },
    });
    if (mode === "throw")
      vi.spyOn(stdout, "write").mockImplementation(() => {
        throw failure;
      });
    const failed = vi.fn();
    const transport = new DrainingStdioTransport(new PassThrough(), stdout, {
      onDeliveryError: failed,
    });
    await transport.start();
    await expect(
      transport.send({ jsonrpc: "2.0", id: 1, result: {} }),
    ).rejects.toThrow("output failed");
    expect(failed).toHaveBeenCalledExactlyOnceWith(failure);
    await transport.close();
  },
);

it("waits for a successful write callback even below the high-water mark", async () => {
  let finishWrite: (() => void) | undefined;
  const stdout = new Writable({
    write(_chunk, _encoding, callback) {
      finishWrite = callback;
    },
  });
  const transport = new DrainingStdioTransport(new PassThrough(), stdout);
  await transport.start();
  let sent = false;
  const sending = transport
    .send({ jsonrpc: "2.0", id: 1, result: {} })
    .then(() => {
      sent = true;
    });
  try {
    await Promise.resolve();
    expect(sent).toBe(false);
  } finally {
    finishWrite?.();
    await sending;
    await transport.close();
  }
});

it("releases publication admission after a response write exceeds the EOF deadline", async () => {
  const stdin = new PassThrough();
  let initialized = false;
  let finishWrite: (() => void) | undefined;
  const stdout = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) {
      const message = JSON.parse(chunk.toString("utf8")) as { id?: number };
      if (message.id === 42) finishWrite = callback;
      else {
        if (message.id === 0) initialized = true;
        callback();
      }
    },
  });
  const transport = new DrainingStdioTransport(stdin, stdout, {
    drainTimeoutMs: 20,
  });
  const server = new EvidenceMcpServer(
    { name: "stdio-publication-test", version: "1" },
    { capabilities: {} },
    undefined,
    createToolResultDelivery(4096),
  );
  const admissions = new Set<Promise<unknown>>();
  const session = {
    withAdmittedAnalysis: (
      _operation: string,
      _signal: AbortSignal | undefined,
      run: (analysis: never) => Promise<unknown>,
    ) => {
      const work = run({} as never).then((value) => ok(value));
      admissions.add(work);
      void work.finally(() => admissions.delete(work));
      return work;
    },
  } as unknown as BinarySessionPort;
  server.registerTool(
    "admitted_tool",
    { inputSchema: z.strictObject({}) },
    async () => {
      const request = currentMcpToolRequest();
      if (request === undefined) throw new Error("Missing request owner");
      await request.admit(
        session,
        "admitted_tool",
        undefined,
        async () => "done",
      );
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
  await server.connect(transport);
  try {
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "1" },
        },
      }) + "\n",
    );
    await expect.poll(() => initialized).toBe(true);
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    stdin.write(
      '{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"admitted_tool","arguments":{}}}\n',
    );
    await expect.poll(() => finishWrite !== undefined).toBe(true);
    expect(admissions.size).toBe(1);
    stdin.end();
    await expect.poll(() => admissions.size).toBe(0);
    expect(stdout.destroyed).toBe(false);
  } finally {
    finishWrite?.();
    await Promise.allSettled(admissions);
    await server.close();
  }
});

it("finishes EOF drain when cancellation preceded the response write", async () => {
  const stdin = new PassThrough();
  let finishWrite: (() => void) | undefined;
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      finishWrite = callback;
    },
  });
  const transport = new DrainingStdioTransport(stdin, stdout);
  const received: JSONRPCMessage[] = [];
  transport.onmessage = (message) => received.push(message);
  let closed = false;
  transport.onclose = () => {
    closed = true;
  };
  await transport.start();
  stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n');
  stdin.write(
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n',
  );
  expect(received).toHaveLength(2);
  const sending = transport.send({ jsonrpc: "2.0", id: 1, result: {} });
  stdin.end();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    const completeWrite = finishWrite;
    finishWrite = undefined;
    completeWrite?.();
    await sending;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(true);
  } finally {
    finishWrite?.();
    await transport.close();
    await sending.catch(() => undefined);
  }
});

it("cancels a running MCP request when stdout closes before its reply starts", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent = collectStdout(stdout);
  const failed = vi.fn();
  const transport = new DrainingStdioTransport(stdin, stdout, {
    onDeliveryError: failed,
  });
  const server = new EvidenceMcpServer(
    { name: "stdio-disconnect-test", version: "1" },
    {},
    undefined,
    createToolResultDelivery(4096),
  );
  server.enableRequestTracking();
  const started = createDeferred<AbortSignal>();
  const release = createDeferred<void>();
  server.registerTool("held", {}, async (context) => {
    started.resolve(context.mcpReq.signal);
    await release.promise;
    return { content: [{ type: "text", text: "done" }] };
  });
  await server.connect(transport);
  try {
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "1" },
        },
      }) + "\n",
    );
    await expect
      .poll(() => sent)
      .toContainEqual(
        expect.objectContaining({ id: 0, result: expect.any(Object) }),
      );
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    stdin.write(
      '{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"held","arguments":{}}}\n',
    );
    const signal = await started.promise;
    const closed = new Promise<void>((resolve) =>
      stdout.once("close", resolve),
    );
    stdout.destroy();
    await closed;

    expect(failed).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    expect(stdin.listenerCount("data")).toBe(0);
  } finally {
    release.resolve();
    await server.close();
    await server.drainRequests();
    stdin.destroy();
    stdout.destroy();
  }
});

it.each([
  { pending: 1, acknowledgedBeforeClose: false },
  { pending: 3, acknowledgedBeforeClose: true },
])(
  "retires $pending pending MCP sends on silent stdout closure before stdin EOF",
  async ({ pending, acknowledgedBeforeClose }) => {
    const input = new PassThrough();
    let acknowledge = acknowledgedBeforeClose;
    const output = new Writable({
      write(_chunk, _encoding, done) {
        if (!acknowledge) return;
        acknowledge = false;
        done();
      },
    });
    const failed = vi.fn();
    const transport = new DrainingStdioTransport(input, output, {
      onDeliveryError: failed,
    });
    await transport.start();
    try {
      if (acknowledgedBeforeClose)
        await transport.send({ jsonrpc: "2.0", id: 0, result: {} });

      const sends = Promise.allSettled(
        Array.from({ length: pending }, (_, index) =>
          transport.send({ jsonrpc: "2.0", id: index + 1, result: {} }),
        ),
      );
      const closed = new Promise<void>((resolve) =>
        output.once("close", resolve),
      );
      output.destroy();
      await closed;

      expect(failed).toHaveBeenCalledTimes(1);
      expect(input.listenerCount("data")).toBe(0);
      expect(output.listenerCount("close")).toBe(0);
      expect((await sends).map(({ status }) => status)).toEqual(
        Array.from({ length: pending }, () => "rejected"),
      );
    } finally {
      await transport.close();
      output.destroy();
      input.destroy();
    }
  },
);

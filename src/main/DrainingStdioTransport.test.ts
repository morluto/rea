import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { DrainingStdioTransport } from "./DrainingStdioTransport.js";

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

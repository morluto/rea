import { phaseArrival } from "../../tests/support/lifecycleHarness.js";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { PassThrough, Writable } from "node:stream";
import { expect, it } from "vitest";
import { DrainingStdioTransport } from "./DrainingStdioTransport.js";

it("does not reattach stdin when close races startup", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new DrainingStdioTransport(input, output);
  try {
    const starting = transport.start();
    await Promise.allSettled([starting, transport.close()]);
    expect(input.listenerCount("data")).toBe(0);
    expect(input.listenerCount("end")).toBe(0);
    expect(input.listenerCount("close")).toBe(0);
  } finally {
    input.destroy();
    output.destroy();
  }
});

it("rejects start after explicit close", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new DrainingStdioTransport(input, output);
  try {
    await transport.close();
    await expect(transport.start()).rejects.toThrow(/transport closed/);
  } finally {
    input.destroy();
    output.destroy();
  }
});

const request = (id: number) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" }) + "\n";
const cancel = (requestId: number) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId },
  }) + "\n";

const startDrain = async (
  stdout: Writable = new PassThrough(),
  drainTimeoutMs = 5000,
) => {
  const stdin = new PassThrough();
  const timeouts: number[] = [];
  const transport = new DrainingStdioTransport(stdin, stdout, {
    drainTimeoutMs,
    onDrainTimeout: (remaining) => timeouts.push(remaining),
  });
  let closed = false;
  const done = new Promise<void>((resolve) => {
    transport.onclose = () => {
      closed = true;
      resolve();
    };
  });
  const received: unknown[] = [];
  transport.onmessage = (message) => received.push(message);
  await transport.start();
  return {
    stdin,
    transport,
    timeouts,
    received,
    done,
    get closed() {
      return closed;
    },
  };
};

const endInput = async (stdin: PassThrough, input: string) => {
  const ended = once(stdin, "end");
  stdin.end(input);
  await ended;
  await setImmediate();
};

it("drains both replies including id zero and ignores an incoming response", async () => {
  const stdout = new PassThrough();
  const drain = await startDrain(stdout);
  await endInput(
    drain.stdin,
    '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' +
      request(0) +
      '{"jsonrpc":"2.0","id":99,"result":{"roots":[]}}\n',
  );
  expect(drain.received).toHaveLength(3);
  expect(drain.closed).toBe(false);
  const first = { jsonrpc: "2.0", id: 1, result: { ok: 1 } } as const;
  const second = { jsonrpc: "2.0", id: 0, result: { ok: 2 } } as const;
  await drain.transport.send(first);
  await setImmediate();
  expect(drain.closed).toBe(false);
  await drain.transport.send(second);
  await drain.done;
  expect(drain.timeouts).toEqual([]);
  const output: Buffer = stdout.read();
  expect(
    output
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([first, second]);
});

it.each([
  ["empty", ""],
  ["cancelled", request(7) + cancel(7)],
])("closes on %s EOF without a timeout", async (_, input) => {
  const drain = await startDrain();
  drain.stdin.end(input);
  await drain.done;
  expect(drain.timeouts).toEqual([]);
  expect(drain.stdin.isPaused()).toBe(true);
});

it("pauses input and reports unanswered requests at the drain deadline", async () => {
  const drain = await startDrain(undefined, 50);
  drain.stdin.end(request(1) + request(2));
  await drain.done;
  expect(drain.timeouts).toEqual([2]);
  expect(drain.stdin.isPaused()).toBe(true);
});

it("closes immediately with an unanswered request on explicit close", async () => {
  const drain = await startDrain();
  drain.stdin.write(request(10));
  expect(drain.received).toHaveLength(1);
  await drain.transport.close();
  expect(drain.closed).toBe(true);
  expect(drain.stdin.isPaused()).toBe(true);
});

it("keeps a duplicate id pending after an error reply", async () => {
  const drain = await startDrain();
  await endInput(drain.stdin, request(5) + request(5));
  await drain.transport.send({
    jsonrpc: "2.0",
    id: 5,
    error: { code: -32600, message: "duplicate" },
  });
  await setImmediate();
  expect(drain.closed).toBe(false);
  await drain.transport.send({ jsonrpc: "2.0", id: 5, result: { ok: true } });
  await drain.done;
  expect(drain.timeouts).toEqual([]);
});

it("waits for a backpressured write cancelled before EOF", async () => {
  const write = phaseArrival<() => void>();
  const written: string[] = [];
  const drain = await startDrain(
    new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        written.push(chunk.toString("utf8"));
        write.arrive(callback);
      },
    }),
  );
  drain.stdin.write(request(11));
  expect(drain.received).toHaveLength(1);
  const sending = drain.transport.send({
    jsonrpc: "2.0",
    id: 11,
    result: { payload: "x".repeat(32) },
  });
  const release = await write.reached(sending, "stdout write");
  try {
    await endInput(drain.stdin, cancel(11));
    expect(drain.closed).toBe(false);
  } finally {
    release();
    await sending;
  }
  await drain.done;
  expect(drain.timeouts).toEqual([]);
  expect(written.join("")).toContain('"id":11');
});

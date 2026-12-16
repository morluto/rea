import { PassThrough } from "node:stream";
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

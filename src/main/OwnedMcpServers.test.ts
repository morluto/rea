import { expect, it } from "vitest";
import { OwnedMcpServers } from "./OwnedMcpServers.js";

it("shares a failed SDK close across protocol and runtime shutdown and permits retry", async () => {
  const servers = new OwnedMcpServers<{ close(): Promise<void> }>();
  let calls = 0;
  const failure = new Error("close failed");
  const server = servers.create(() => ({
    close: async () => {
      calls++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (calls === 1) throw failure;
    },
  }));
  const direct = server.close();
  const all = servers.closeAll();
  const [result] = await Promise.allSettled([direct]);
  const group = await all;
  expect(calls).toBe(1);
  expect(result).toEqual({ status: "rejected", reason: failure });
  expect(group).toEqual([result]);
  expect(await servers.closeAll()).toEqual([
    { status: "fulfilled", value: undefined },
  ]);
  expect(calls).toBe(2);
  expect(await servers.closeAll()).toEqual([]);
});

it("publishes the shared close before invoking a synchronous SDK close hook", async () => {
  const servers = new OwnedMcpServers<{ close(): Promise<void> }>();
  let calls = 0;
  let joined: Promise<void> | undefined;
  const server = servers.create(() => ({
    close: () => {
      calls += 1;
      if (calls === 1) joined = server.close();
      return Promise.resolve();
    },
  }));
  const attempt = server.close();
  await attempt;
  expect(joined).toBe(attempt);
  expect(calls).toBe(1);
});

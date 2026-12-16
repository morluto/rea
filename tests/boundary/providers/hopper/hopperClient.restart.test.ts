import { describe, expect, it, onTestFinished } from "vitest";
import { HopperClient } from "../../../../src/hopper/HopperClient.js";

import {
  HopperFixtureLauncher as FixtureLauncher,
  startHopperFixtureClient as startClient,
} from "./hopperClient.fixture.js";

describe("HopperClient restart", () => {
  it("does not finish startup after an immediate close", async () => {
    const client = new HopperClient({
      launcher: new FixtureLauncher(),
      startupTimeoutMs: 1_000,
    });
    onTestFinished(async () => {
      await client.close();
    });

    const starting = client.start();
    await client.close();

    const result = await starting;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error._tag).toBe("HopperProtocolError");
  });

  it("starts a fresh session after close completes", async () => {
    const launcher = new FixtureLauncher();
    const client = await startClient(launcher);
    await client.close();
    const [previous] = launcher.processes;
    expect(previous?.exitCode !== null || previous?.signalCode !== null).toBe(
      true,
    );

    const restarted = await client.start();
    expect(launcher.processes).toHaveLength(2);
    // The restart reports the new bridge process, not the closed one.
    expect(restarted).toEqual({
      ok: true,
      value: {
        name: "REA Hopper bridge",
        version: "1.0.0",
        processId: launcher.processes[1]?.pid,
        maxRequestBytes: 16 * 1024 * 1024,
      },
    });
    expect(launcher.processes[1]?.pid).not.toBe(previous?.pid);
  });

  it("serializes a restart requested while close is in progress", async () => {
    const client = await startClient();
    const closing = client.close();
    const restarting = client.start();

    await closing;
    await expect(restarting).resolves.toEqual({
      ok: true,
      value: {
        name: "REA Hopper bridge",
        version: "1.0.0",
        processId: expect.any(Number),
        maxRequestBytes: 16 * 1024 * 1024,
      },
    });
    await expect(client.callTool("echo", { value: "fresh" })).resolves.toEqual({
      ok: true,
      value: { value: "fresh" },
    });
  });
});

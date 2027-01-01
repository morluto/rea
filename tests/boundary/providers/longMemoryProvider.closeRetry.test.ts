import { beforeEach, describe, expect, it, vi } from "vitest";

import { createDeferred } from "../../fixtures/deferred.js";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import { waitFor } from "../../support/testWait.js";

const mocks = vi.hoisted(() => {
  const close = vi.fn<() => Promise<void>>();
  const ingest = vi.fn(async () => ({
    node: { content: { raw: "hello" } },
  }));
  const recall = vi.fn(async () => ({ items: [] }));
  const createMemory = vi.fn(async () => ({ ingest, recall, close }));
  return { close, ingest, recall, createMemory };
});

vi.mock("longmemory", () => ({ createMemory: mocks.createMemory }));

import { createLongMemoryProvider } from "../../../src/providers/LongMemoryProvider.js";

describe("LongMemoryProvider lifecycle", () => {
  beforeEach(() => {
    mocks.close.mockReset();
    mocks.ingest.mockReset();
    mocks.recall.mockReset();
    mocks.createMemory.mockClear();
  });

  it("retains the instance and retries after a failed close", async () => {
    mocks.close.mockRejectedValueOnce(new Error("close failed"));
    const provider = createLongMemoryProvider();
    await expect(
      provider.ingest({ user_id: "alice", text: "I prefer TypeScript" }),
    ).resolves.toMatchObject({ ok: true });

    const failure = await provider.close().catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      providerId: "longmemory",
      operation: "close_memory",
      cleanupIncomplete: true,
      cleanupResources: ["in-memory store"],
    });
    await expect(provider.close()).resolves.toBeUndefined();
    expect(failure).toMatchObject({
      cleanupIncomplete: false,
      cleanupResources: [],
    });
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  it("shares a pending close attempt between callers", async () => {
    const closeGate = createDeferred<void>();
    mocks.close.mockImplementationOnce(() => closeGate.promise);
    const provider = createLongMemoryProvider();
    await expect(
      provider.ingest({ user_id: "alice", text: "I prefer TypeScript" }),
    ).resolves.toMatchObject({ ok: true });

    const first = provider.close();
    const second = provider.close();
    try {
      await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
      expect(mocks.close).toHaveBeenCalledTimes(1);
    } finally {
      closeGate.resolve();
      await Promise.all([first, second]);
    }
  });

  it("waits for a started ingest before closing its store", async () => {
    const events: string[] = [];
    const ingestGate = createDeferred<void>();
    const started = createDeferred<void>();
    mocks.ingest.mockImplementationOnce(async () => {
      events.push("ingest started");
      started.resolve();
      await ingestGate.promise;
      events.push("ingest finished");
      return { node: { content: { raw: "hello" } } };
    });
    mocks.close.mockImplementationOnce(async () => {
      events.push("memory closed");
    });

    const provider = createLongMemoryProvider();
    const ingest = provider.ingest({
      user_id: "alice",
      text: "I prefer TypeScript",
    });
    let close: Promise<void> | undefined;
    try {
      await awaitAcknowledgement(
        started.promise,
        ingest,
        "memory ingest start",
      );
      close = provider.close();
      expect(events).not.toContain("memory closed");
    } finally {
      ingestGate.resolve();
      await Promise.allSettled([ingest]);
      await close?.catch(() => undefined);
    }

    expect(events).toEqual([
      "ingest started",
      "ingest finished",
      "memory closed",
    ]);
  });

  it("rejects operations after close instead of reopening the store", async () => {
    const provider = createLongMemoryProvider();
    await expect(
      provider.ingest({ user_id: "alice", text: "I prefer TypeScript" }),
    ).resolves.toMatchObject({ ok: true });
    await expect(provider.close()).resolves.toBeUndefined();

    const afterClose = await provider.recall({
      text: "What language?",
      mode: "strict",
    });
    expect(afterClose.ok).toBe(false);
    await expect(provider.close()).resolves.toBeUndefined();
    expect(mocks.createMemory).toHaveBeenCalledTimes(1);
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });
});

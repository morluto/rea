import { beforeEach, describe, expect, it, vi } from "vitest";

import { waitFor } from "../../support/testWait.js";

const mocks = vi.hoisted(() => {
  const close = vi.fn<() => Promise<void>>();
  const createMemory = vi.fn(async () => ({
    ingest: vi.fn(async () => ({ node: { content: { raw: "hello" } } })),
    recall: vi.fn(async () => ({ items: [] })),
    close,
  }));
  return { close, createMemory };
});

vi.mock("longmemory", () => ({ createMemory: mocks.createMemory }));

import { createLongMemoryProvider } from "../../../src/providers/LongMemoryProvider.js";

describe("LongMemoryProvider close", () => {
  beforeEach(() => {
    mocks.close.mockReset();
    mocks.createMemory.mockClear();
  });

  it("retains the instance and retries after a failed close", async () => {
    mocks.close.mockRejectedValueOnce(new Error("close failed"));
    const provider = createLongMemoryProvider();
    await expect(
      provider.ingest({ user_id: "alice", text: "I prefer TypeScript" }),
    ).resolves.toMatchObject({ ok: true });

    await expect(provider.close()).rejects.toThrow("close failed");
    await expect(provider.close()).resolves.toBeUndefined();
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  it("shares a pending close attempt between callers", async () => {
    let releaseClose!: () => void;
    mocks.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseClose = resolve;
        }),
    );
    const provider = createLongMemoryProvider();
    await expect(
      provider.ingest({ user_id: "alice", text: "I prefer TypeScript" }),
    ).resolves.toMatchObject({ ok: true });

    const first = provider.close();
    const second = provider.close();
    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
    releaseClose();

    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });
});

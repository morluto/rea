import { open, type FileHandle } from "node:fs/promises";
import { vi } from "vitest";

type FileHandleRead = (
  this: FileHandle,
  ...args: unknown[]
) => Promise<{ readonly bytesRead: number; readonly buffer: unknown }>;

/**
 * On the next read of `path`'s file, abort `controller` with `reason`. Every
 * close of that exact descriptor then fails until `release` is called, so the
 * read's owner must retain it; `closeAttempts` counts closes of it.
 * `closeStarted` settles when its first close begins; with `holdClose`, that
 * close waits for it before it fails.
 */
export const cancelReadWithFailingClose = async (
  path: string,
  controller: AbortController,
  reason: unknown,
  options: { readonly holdClose?: Promise<void> } = {},
) => {
  const probe = await open(path, "r");
  const identity = await probe.stat();
  const prototype = Object.getPrototypeOf(probe) as { read: FileHandleRead };
  await probe.close();
  const originalRead = prototype.read;
  let descriptor: FileHandle | undefined;
  let failing = true;
  const state = { closeAttempts: 0 };
  let started: (() => void) | undefined;
  const closeStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...args: unknown[]
  ) {
    if (descriptor === undefined) {
      const current = await this.stat();
      if (current.dev === identity.dev && current.ino === identity.ino) {
        descriptor = this;
        // FileHandle defines close on each instance, not its prototype.
        const close = this.close.bind(this);
        this.close = async () => {
          state.closeAttempts += 1;
          started?.();
          if (state.closeAttempts === 1) await options.holdClose;
          if (failing) throw new Error("controlled descriptor close failure");
          await close();
        };
        controller.abort(reason);
      }
    }
    return originalRead.call(this, ...args);
  });
  return {
    state,
    closeStarted,
    release: () => {
      failing = false;
    },
  };
};

import type { BigIntStats, Mode, Stats, StatOptions } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { onTestFinished, vi } from "vitest";

interface HandleCalls {
  read: {
    args: [
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ];
    result: { bytesRead: number; buffer: Buffer };
  };
  stat: { args: [options?: StatOptions]; result: Stats | BigIntStats };
  chmod: { args: [mode: Mode]; result: void };
}

type HandlePrototype = {
  [Method in keyof HandleCalls]: (
    ...args: HandleCalls[Method]["args"]
  ) => Promise<HandleCalls[Method]["result"]>;
};

const probe = await open(process.execPath, "r");
const prototype = Object.getPrototypeOf(probe) as HandlePrototype;
await probe.close();

export const interceptFileHandles = <Method extends keyof HandleCalls>(
  method: Method,
  onCall: (call: {
    readonly handle: FileHandle;
    readonly args: HandleCalls[Method]["args"];
    readonly run: (
      ...args: HandleCalls[Method]["args"]
    ) => Promise<HandleCalls[Method]["result"]>;
  }) => Promise<HandleCalls[Method]["result"]>,
  { once = false }: { readonly once?: boolean } = {},
) => {
  const native: HandlePrototype[Method] = prototype[method];
  const intercept = function (
    this: FileHandle,
    ...args: HandleCalls[Method]["args"]
  ) {
    return onCall({
      handle: this,
      args,
      run: (...changed) => Reflect.apply(native, this, changed),
    });
  };
  const spy = vi.spyOn(prototype, method);
  if (once) spy.mockImplementationOnce(intercept as never);
  else spy.mockImplementation(intercept as never);
  onTestFinished(() => spy.mockRestore());
  return spy;
};

export const interceptHandleClose = (
  handle: FileHandle,
  onClose: (attempt: number, close: () => Promise<void>) => Promise<void>,
) => {
  const close = handle.close.bind(handle);
  let attempts = 0;
  handle.close = () => onClose(++attempts, close);
  onTestFinished(close);
};

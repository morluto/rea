import { expect, it } from "vitest";
import { KunaSingleFunctionCache } from "./KunaSingleFunctionCache.js";

for (const shared of [false, true]) {
  it(`preserves cancellation when sharing is ${shared}`, async () => {
    const caller = new AbortController();
    const reason = new Error("cancelled");
    caller.signal.addEventListener("abort", (event) =>
      event.stopImmediatePropagation(),
    );
    const cache = new KunaSingleFunctionCache(
      new AbortController().signal,
      () => true,
      (work) => work,
      () => {
        throw new Error("unexpected failure");
      },
    );
    const start = async () => ({ ok: true as const, value: "text" });
    const first = cache.join("decompile", "1", caller.signal, start);
    const second = shared
      ? cache.join("decompile", "1", undefined, start)
      : undefined;
    caller.abort(reason);
    const result = await first;
    if (typeof result === "symbol" || result.ok)
      throw new Error("expected cancellation");
    expect(result.error.cause).toBe(reason);
    if (second) expect(await second).toEqual({ ok: true, value: "text" });
  });
}

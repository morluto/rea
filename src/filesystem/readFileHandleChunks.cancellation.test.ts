import { open } from "node:fs/promises";
import { expect, it } from "vitest";
import { readFileHandleChunks } from "./readFileHandleChunks.js";

it("destroys an idle file stream before a consumer starts", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const handle = await open(process.execPath, "r");
  try {
    const source = readFileHandleChunks(handle, { signal: caller.signal });
    source.on("error", () => undefined);
    caller.abort(reason);
    expect(source.destroyed).toBe(true);
    expect(source.errored).toMatchObject({ cause: reason });
    source.destroy();
  } finally {
    await handle.close();
  }
});

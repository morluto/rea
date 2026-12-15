import { expect, it } from "vitest";
import { withPlaywrightExecutionBoundary } from "./PlaywrightExecutionBoundary.js";

it("keeps a queued Playwright result from winning after abort", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const pending = withPlaywrightExecutionBoundary(
    () => Promise.resolve("late"),
    undefined,
    caller.signal,
  );
  caller.abort(reason);
  await expect(pending).rejects.toMatchObject({ cause: reason });
});

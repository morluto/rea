import { expect, it } from "vitest";
import { withCdpDiscoveryDeadline } from "./CdpEndpoint.js";

it("forwards caller cancellation to active discovery work", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const pending = withCdpDiscoveryDeadline(
    "observe_web_session",
    caller.signal,
    async (active) => {
      caller.abort(reason);
      active.throwIfAborted();
      return "late";
    },
    1000,
  );
  await expect(pending).rejects.toMatchObject({ cause: reason });
});

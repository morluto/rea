import { expect, it } from "vitest";
import { delayWithCancellation } from "./CdpCaptureValues.js";

it("rejects cancellation during the last capture interval", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const pending = delayWithCancellation(10, "observe_web_session", caller.signal);
  caller.abort(reason);
  await expect(pending).rejects.toMatchObject({ cause: reason });
});

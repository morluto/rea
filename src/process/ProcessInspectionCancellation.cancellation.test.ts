import { expect, it } from "vitest";
import {
  waitForProcessOwnershipInspection,
} from "./ProcessInspectionCancellation.js";

it("cancels an active inspection backoff on a shared signal", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const pending = waitForProcessOwnershipInspection(10, caller.signal);
  caller.abort(reason);
  await expect(pending).rejects.toMatchObject({
    _tag: "ProcessOwnershipInspectionCancelled",
    reason,
  });
});

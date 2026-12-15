import { expect, it } from "vitest";
import { CdpExecutionWindow } from "./CdpExecutionWindow.js";

it("shares the armed window without stranding the first wait", async () => {
  const window = new CdpExecutionWindow({
    operation: "observe_web_execution",
    options: {},
    target: { frame_id: "root" },
    document: { onNavigation: () => () => undefined },
  });
  const first = window.start(10);
  const second = window.start(20);
  window.end("document_changed");
  expect(second).toBe(first);
  await expect(first).resolves.toBe("document_changed");
});

it("rejects an active window even if another subscriber stops abort", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const window = new CdpExecutionWindow({
    operation: "observe_web_execution",
    options: { signal: caller.signal },
    target: { frame_id: "root" },
    document: { onNavigation: () => () => undefined },
  });
  const pending = window.start(10);
  caller.abort(reason);
  await expect(pending).rejects.toMatchObject({ cause: reason });
});

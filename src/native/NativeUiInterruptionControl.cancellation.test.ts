import { expect, it } from "vitest";
import { NativeUiInterruptionControl } from "./NativeUiInterruptionControl.js";

for (const first of ["caller", "deadline"]) {
  it(`preserves ${first} as the first UI interruption`, () => {
    const caller = new AbortController();
    const reason = new Error("cancelled");
    caller.signal.addEventListener("abort", (event) =>
      event.stopImmediatePropagation(),
    );
    const other = new AbortController();
    const control = new NativeUiInterruptionControl(
      first === "caller" ? caller.signal : other.signal,
      first === "caller" ? other.signal : caller.signal,
    );
    caller.abort(reason);
    other.abort();
    expect(control.signal.reason).toBe(reason);
    control.dispose();
  });
}

it("detaches both inputs on disposal", () => {
  const caller = new AbortController();
  const deadline = new AbortController();
  const control = new NativeUiInterruptionControl(
    caller.signal,
    deadline.signal,
  );
  control.dispose();
  deadline.abort();
  caller.abort();
  expect(control.signal.aborted).toBe(false);
});

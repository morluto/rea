import { expect, it } from "vitest";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { DesktopBuildOwnedWork } from "./DesktopBuildOwnedWork.js";
import { ok } from "../../domain/result.js";

it("retains the failed helper and disposes siblings before retry", async () => {
  const owner = new DesktopBuildOwnedWork();
  const failure = new Error("stop failed");
  const disposed: string[] = [];
  let attempts = 0;
  owner.retain({
    stop: async () => {
      if (++attempts === 1) throw failure;
      return { status: "terminated" };
    },
    dispose: () => {
      disposed.push("first");
    },
  });
  owner.retain({
    stop: async () => ({ status: "already-exited" }),
    dispose: () => {
      disposed.push("second");
    },
  });
  expect(await owner.close()).toEqual([failure]);
  expect(disposed).toEqual(["second"]);
  expect(await owner.close()).toEqual([]);
  expect(disposed).toEqual(["second", "first"]);
});

it("aborts and joins admitted work when the callback starts closing", async () => {
  const owner = new DesktopBuildOwnedWork();
  const held = phaseGate<{ signal: AbortSignal; closing: Promise<Error[]> }>();
  const running = owner.run(
    "measure",
    new AbortController().signal,
    async (signal) => {
      await held.hold({ signal, closing: owner.close() });
      return ok(1);
    },
  );
  const { signal, closing } = await held.reached(
    running,
    "desktop build callback starts closing",
  );
  let closed = false;
  const observedClose = closing.then((failures) => {
    closed = true;
    return failures;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const closedBeforeRelease = closed;
  held.release();
  await expect(running).resolves.toEqual(ok(1));
  await expect(observedClose).resolves.toEqual([]);
  expect(signal.aborted).toBe(true);
  expect(closedBeforeRelease).toBe(false);
});

import { setImmediate as settled } from "node:timers/promises";

import { expect, it } from "vitest";

import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { ok } from "../../domain/result.js";
import { DesktopBuildTurns } from "./DesktopBuildTurns.js";

const signal = () => new AbortController().signal;

it("runs one call at a time in the order they arrive, and frees the turn of a call that throws", async () => {
  const turns = new DesktopBuildTurns();
  const log: string[] = [];
  const first = phaseGate();
  const throwing = turns.run("first", signal(), async () => {
    log.push("first");
    await first.hold();
    throw new Error("the driver broke");
  });
  const second = turns.run("second", signal(), async () => {
    log.push("second");
    return ok("second");
  });
  await first.reached(throwing, "first turn");
  await settled();
  first.release();
  expect(log).toEqual(["first"]);
  await expect(throwing).rejects.toThrow("the driver broke");
  await expect(second).resolves.toEqual(ok("second"));
  expect(log).toEqual(["first", "second"]);
});

it("keeps the place of a call cancelled while it waits, so the one after it still waits", async () => {
  const turns = new DesktopBuildTurns();
  const log: string[] = [];
  const running = phaseGate();
  const first = turns.run("running", signal(), async () => {
    log.push("running");
    await running.hold();
    return ok("running");
  });
  const caller = new AbortController();
  const cancelled = turns.run("cancelled", caller.signal, async () =>
    ok("ran"),
  );
  const last = turns.run("last", signal(), async () => {
    log.push("last");
    return ok("last");
  });
  await running.reached(first, "active turn");
  const reason = { caller: "the client went away" };
  caller.abort(reason);
  const cancellation = await cancelled;
  expect(cancellation).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", operation: "cancelled" },
  });
  expect(!cancellation.ok && cancellation.error.cause).toBe(reason);
  await settled();
  expect(log).toEqual(["running"]);
  running.release();
  await first;
  await last;
  expect(log).toEqual(["running", "last"]);
});

it("on close cancels the call running, refuses those waiting and runs once the running one has ended", async () => {
  const turns = new DesktopBuildTurns();
  const log: string[] = [];
  const held = phaseGate<AbortSignal>();
  const running = turns.run("running", signal(), async (turn) => {
    await held.hold(turn);
    log.push("running ended");
    return ok("finished");
  });
  const waiting = turns.run("waiting", signal(), async () => ok("ran"));
  const turn = await held.reached(running, "turn before close");
  const closed = turns.close(async () => {
    log.push("closed");
    return "down";
  });
  expect(await waiting).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", operation: "waiting" },
  });
  expect(turn.aborted).toBe(true);
  await settled();
  expect(log).toEqual([]);
  held.release();
  expect(await closed).toBe("down");
  expect(await running).toEqual(ok("finished"));
  expect(log).toEqual(["running ended", "closed"]);
  expect(
    await turns.run("later", signal(), async () => ok("ran")),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
});

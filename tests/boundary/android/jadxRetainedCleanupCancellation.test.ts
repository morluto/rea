import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it as test, vi } from "vitest";

import { AndroidAnalysisService } from "../../../src/application/android/AndroidAnalysisService.js";
import { JadxSession } from "../../../src/android/JadxSession.js";
import { createJadxProtocolFixture as setup } from "../../fixtures/android/jadx.js";
import { writeJadxJarInventory } from "../../fixtures/android/jadxJar.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { expectProviderLaunchCleanup } from "../../support/process/expectProviderLaunchCleanup.js";

const it = test.skipIf(process.platform === "win32");

it("cancels a request waiting for a retained engine retirement", async () => {
  const { apk, jar, launches, provider } = await setup();
  const service = new AndroidAnalysisService(provider);
  const gate = phaseGate();
  const originalClose = JadxSession.prototype.close;
  let closeCalls = 0;
  const close = vi
    .spyOn(JadxSession.prototype, "close")
    .mockImplementation(function (this: JadxSession) {
      closeCalls += 1;
      if (closeCalls === 1)
        return gate.hold().then(() => originalClose.call(this));
      return originalClose.call(this);
    });
  const controller = new AbortController();
  const reason = { caller: "cancel during retained engine retirement" };
  let waiting: ReturnType<typeof service.execute> | undefined;
  try {
    const first = await service.execute("inspect_android_package", {
      path: apk,
    });
    if (!first.ok) throw first.error;
    await writeJadxJarInventory(jar, ["fixture/NewEngineMarker.class"]);
    waiting = service.execute(
      "inspect_android_package",
      { path: apk },
      { signal: controller.signal },
    );
    await gate.reached(waiting, "jadx retained engine retirement");
    controller.abort(reason);
    const settled = await Promise.race([
      waiting,
      nextTurn(
        "android request stayed blocked behind retained cleanup" as const,
      ),
    ]);
    if (typeof settled === "string") throw new Error(settled);
    expect(settled.ok).toBe(false);
    if (settled.ok) throw new Error("Expected a cancelled request");
    expect(settled.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: false,
    });
    expect(closeCalls).toBe(1);
    expect(launches).toHaveLength(1);
    const later = service.execute("inspect_android_package", { path: apk });
    const waitingForRetirement = await Promise.race([
      later.then(() => "settled" as const),
      nextTurn("later request started another close" as const),
    ]);
    expect(waitingForRetirement).toBe("later request started another close");
    expect(closeCalls).toBe(1);
    gate.release();
    const retried = await later;
    if (!retried.ok) throw retried.error;
    expect(launches).toHaveLength(2);
    await provider.close();
    await expectProviderLaunchCleanup(launches);
  } finally {
    controller.abort(reason);
    gate.release();
    await waiting;
    close.mockRestore();
    await provider.close();
    await expectProviderLaunchCleanup(launches);
  }
});

it("cancels a request waiting for a retained cleanup retry", async () => {
  const { apk, jar, launches, provider } = await setup();
  const service = new AndroidAnalysisService(provider);
  const gate = phaseGate();
  const originalClose = JadxSession.prototype.close;
  let closeCalls = 0;
  const close = vi
    .spyOn(JadxSession.prototype, "close")
    .mockImplementation(function (this: JadxSession) {
      closeCalls += 1;
      if (closeCalls === 1)
        return Promise.reject(new Error("fixture retained close failure"));
      if (closeCalls === 2)
        return gate.hold().then(() => originalClose.call(this));
      return originalClose.call(this);
    });
  const controller = new AbortController();
  const reason = { caller: "cancel during retained cleanup retry" };
  let waiting: ReturnType<typeof service.execute> | undefined;
  try {
    const first = await service.execute("inspect_android_package", {
      path: apk,
    });
    if (!first.ok) throw first.error;
    await writeJadxJarInventory(jar, ["fixture/NewEngineMarker.class"]);
    const failed = await service.execute("inspect_android_package", {
      path: apk,
    });
    if (failed.ok) throw new Error("Expected retained engine retirement");
    expect(failed.error).toMatchObject({ cleanupIncomplete: true });
    expect(closeCalls).toBe(1);
    waiting = service.execute(
      "inspect_android_package",
      { path: apk },
      { signal: controller.signal },
    );
    await gate.reached(waiting, "jadx retained cleanup retry");
    controller.abort(reason);
    const settled = await Promise.race([
      waiting,
      nextTurn(
        "android request stayed blocked behind retained cleanup" as const,
      ),
    ]);
    if (typeof settled === "string") throw new Error(settled);
    expect(settled.ok).toBe(false);
    if (settled.ok) throw new Error("Expected a cancelled request");
    expect(settled.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: false,
    });
    expect(closeCalls).toBe(2);
    expect(failed.error.cleanupIncomplete).toBe(true);
    expect(launches).toHaveLength(1);
    gate.release();
    const later = await service.execute("inspect_android_package", {
      path: apk,
    });
    if (!later.ok) throw later.error;
    expect(closeCalls).toBe(2);
    expect(launches).toHaveLength(2);
    expect(failed.error.cleanupIncomplete).toBe(false);
    await provider.close();
    await expectProviderLaunchCleanup(launches);
  } finally {
    controller.abort(reason);
    gate.release();
    await waiting;
    close.mockRestore();
    await provider.close();
    await expectProviderLaunchCleanup(launches);
  }
});

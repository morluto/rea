import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../resources/ArtifactResourceScope.js";
import { probeGhidraJava } from "./GhidraJavaProbe.js";

it("cancels a Java probe waiting for retained command cleanup", async () => {
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: "/selected/java",
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1)
          throw new Error("injected Java probe cleanup failure");
        await gate.hold();
      },
    },
  };
  resources.retain(owner);
  expect((await resources.release(owner)).kind).toBe("failed");

  const controller = new AbortController();
  const reason = new Error("stop Java probe");
  let launches = 0;
  const probing = probeGhidraJava(
    "/selected/java",
    {},
    {
      resourceOwner: resources.forCloseOwners(),
      signal: controller.signal,
      launcher: async () => {
        launches += 1;
        throw new Error(
          "A probe must not launch while retained cleanup holds the scope",
        );
      },
    },
  );
  try {
    await gate.reached(probing, "retained Java probe cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      probing,
      nextTurn("waiting for retained Java probe cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "ghidra:java",
        cause: reason,
      },
    });
    expect(launches).toBe(0);
  } finally {
    controller.abort();
    gate.release();
    await probing;
  }
  await nextTurn();
  expect(releases).toBe(2);
  expect(resources.hasPending).toBe(false);
});

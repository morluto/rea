import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it } from "vitest";

import { ok } from "../domain/result.js";
import type { AnalysisClient } from "../ports/AnalysisProvider.js";
import {
  phaseGate,
  type PhaseGate,
} from "../../tests/support/lifecycleHarness.js";
import { AnalysisClientCreation } from "./AnalysisClientCreation.js";

const execute = async (): Promise<never> => {
  throw new Error("Unexpected provider execution during cleanup");
};

const client = (): AnalysisClient => ({
  execute,
  close: async () => ok(null),
});

const retentionCreation = (
  clients: { readonly first: AnalysisClient; readonly second: AnalysisClient },
  gate: PhaseGate,
  counts: { releases: number; created: number },
) =>
  new AnalysisClientCreation("fixture", async (_signal, resourceOwner) => {
    counts.created += 1;
    if (counts.created > 1) return clients.second;
    resourceOwner.retain(
      {
        close: async () => {
          counts.releases += 1;
          if (counts.releases === 1)
            throw new Error("controlled retained cleanup failure");
          await gate.hold();
        },
      },
      "/tmp/rea-inspection-fixture",
    );
    await resourceOwner
      .run(async () => undefined)
      .then(
        () => {
          throw new Error("Expected the first retained cleanup to fail");
        },
        () => undefined,
      );
    return clients.first;
  });

it("cancels client creation waiting for retained inspection cleanup", async () => {
  const gate = phaseGate();
  const counts = { releases: 0, created: 0 };
  const first = client();
  const second = client();
  const creation = retentionCreation({ first, second }, gate, counts);
  const controller = new AbortController();
  const reason = new Error("Cancelled during retained inspection cleanup");
  const acquiring = creation.acquire("inspect_fixture", controller.signal);
  try {
    await gate.reached(acquiring, "retained inspection cleanup retry");
    controller.abort(reason);
    const outcome = await Promise.race([
      acquiring.then(
        (value) => value,
        (cause: unknown) => cause,
      ),
      nextTurn("waiting for retained cleanup" as const),
    ]);
    expect(outcome).not.toBe("waiting for retained cleanup");
    if (outcome === "waiting for retained cleanup")
      throw new Error("unreachable");
    expect(outcome).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", cause: reason },
    });
    expect(counts).toEqual({ releases: 2, created: 1 });
    gate.release();
    const again = await creation.acquire("inspect_again");
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.value).toBe(second);
    expect(counts).toEqual({ releases: 2, created: 2 });
    expect(await creation.close()).toEqual(ok(null));
  } finally {
    gate.release();
    await acquiring.catch(() => undefined);
  }
});

it("keeps close waiting for retained inspection cleanup after a cancellation", async () => {
  const gate = phaseGate();
  const counts = { releases: 0, created: 0 };
  const creation = retentionCreation(
    { first: client(), second: client() },
    gate,
    counts,
  );
  const controller = new AbortController();
  const acquiring = creation.acquire("inspect_fixture", controller.signal);
  try {
    await gate.reached(acquiring, "retained inspection cleanup retry");
    controller.abort(new Error("Cancelled during retained inspection cleanup"));
    const outcome = await Promise.race([
      acquiring.then(
        (value) => value,
        (cause: unknown) => cause,
      ),
      nextTurn("waiting for retained cleanup" as const),
    ]);
    expect(outcome).not.toBe("waiting for retained cleanup");
    const closing = creation.close();
    const closingOutcome = await Promise.race([
      closing.then(
        (value) => value,
        (cause: unknown) => cause,
      ),
      nextTurn("close returned before retained cleanup" as const),
    ]);
    expect(closingOutcome).toBe("close returned before retained cleanup");
    gate.release();
    expect(await closing).toEqual(ok(null));
    expect(counts.releases).toBe(2);
  } finally {
    gate.release();
    await acquiring.catch(() => undefined);
  }
});

it("still reports retained inspection cleanup failures during creation", async () => {
  const creation = new AnalysisClientCreation(
    "fixture",
    async (_signal, resourceOwner) => {
      resourceOwner.retain(
        {
          close: async () => {
            throw new Error("controlled retained cleanup failure");
          },
        },
        "/tmp/rea-inspection-fixture",
      );
      return client();
    },
  );
  const outcome = await creation.acquire("inspect_fixture");
  expect(outcome).toMatchObject({
    ok: false,
    error: {
      cleanupIncomplete: true,
      cleanupResources: ["/tmp/rea-inspection-fixture"],
    },
  });
});
